/**
 * Anti-phishing OAuth confirmation interstitial.
 *
 * The provider redirects the user back to `/auth/{provider}/callback` with
 * `code` and `state`. Rather than exchanging the code and immediately issuing
 * tokens to whoever triggered the callback (vulnerable to phishing redirects
 * that trick the user into completing sign-in for an attacker-controlled
 * session token), we render a confirmation page describing the device that
 * started the sign-in. Tokens are issued only after the user explicitly
 * confirms in-browser.
 *
 * The page shows the requesting device's type + OS (derived from the
 * enum-bounded `clientType` captured at init) and, when the client supplied
 * one, a human-readable device name. The device name is UNTRUSTED
 * client-supplied text (recognition aid only, HTML-escaped here); the
 * trustworthy signal is `clientType`.
 *
 * Two handlers are exported:
 *  - `handleProviderCallbackRedirect`: GET handler invoked by the OAuth
 *    provider after user consent. Validates state, exchanges code for tokens
 *    via `AuthService`, stages tokens on the pending session, and renders the
 *    confirmation HTML.
 *  - `handleProviderCallbackAction`: POST handler invoked when the user
 *    submits the confirmation HTML <form> (confirm / deny). Promotes the
 *    staged session to `complete` (or transitions to `denied`). The form
 *    carries the one-time value of the page it was shown on; both buttons
 *    need it.
 *
 * Untrusted inputs handled here:
 *  - `state` and `error_description` come from the OAuth provider URL. State
 *    is regex-validated; error_description is HTML-escaped before reflection.
 *  - Form body for confirm/deny is Zod-parsed (`callbackActionBodySchema`).
 *  - Provider names are interpolated as URL path segments via
 *    `encodeURIComponent` (defense in depth — they are enum-bounded today).
 */

import { z } from "zod";
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { OAuthClient } from "../../clients/auth/oauth-client.js";
import type { UserProfile } from "../../models/api.js";
import { SignInStep } from "../../models/sign-in-step.js";
import type { AuthService } from "../../services/auth-service.js";
import {
  PendingAuthStatus,
  type PendingAuthSession,
  type PendingAuthStore,
} from "../../services/pending-auth-store.js";
import type { SignInStepService } from "../../services/sign-in-step-service.js";
import type { AccountDeletionProofService } from "../../services/account-deletion-proof-service.js";
import { OAuthProviderName } from "../../types/oauth.js";
import { handleDeletionProofAction, handleDeletionProofRedirect } from "./deletion-proof-callback.js";
import {
  escapeHtml,
  renderPage,
  renderRequestingDeviceHtml,
  sendConfirmedPage,
  sendDeniedPage,
  sendErrorPage,
} from "./pages.js";

const pendingStateSchema = z.string().regex(/^[a-f0-9]{64}$/i, "Invalid pending auth state");

const oauthCallbackQuerySchema = z
  .object({
    code: z.string().min(1).optional(),
    state: z.string().min(1),
    error: z.string().min(1).optional(),
    error_description: z.string().min(1).optional(),
  })
  .superRefine((value, context) => {
    if (!value.code && !value.error) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["code"],
        message: "OAuth callback requires either code or error",
      });
    }
  });

const callbackActionBodySchema = z.object({
  state: z.string().min(1),
  action: z.enum(["confirm", "deny"]),
  confirmationToken: z.string().min(1),
});

type ConfirmationAction = z.infer<typeof callbackActionBodySchema>["action"];

const MAX_REFLECTED_ERROR_LENGTH = 200;

type ProviderCallbackDeps<TClient extends OAuthClient> = {
  providerName: OAuthProviderName;
  providerClient: TClient;
  authService: AuthService;
  pendingAuthStore: PendingAuthStore;
  signInStepService: SignInStepService;
  deletionProofService: AccountDeletionProofService;
  clientId: string;
  clientSecret?: string;
  callbackRedirectUri: string;
};

export async function handleProviderCallbackRedirect<TClient extends OAuthClient>(params: {
  request: FastifyRequest;
  reply: FastifyReply;
  deps: ProviderCallbackDeps<TClient>;
}): Promise<FastifyReply> {
  const queryResult = oauthCallbackQuerySchema.safeParse(params.request.query);
  if (!queryResult.success) {
    return sendErrorPage({
      reply: params.reply,
      statusCode: 400,
      title: "Invalid sign-in callback",
      message: "The provider callback was missing required information.",
    });
  }

  const stateResult = pendingStateSchema.safeParse(queryResult.data.state);
  if (!stateResult.success) {
    return sendErrorPage({
      reply: params.reply,
      statusCode: 400,
      title: "Invalid sign-in callback",
      message: "The sign-in request state was invalid.",
    });
  }

  // The provider only returns to registered addresses, so a sign-in that proves an account deletion comes here too.
  const deletionProof = params.deps.deletionProofService.findByState({ state: stateResult.data });
  if (deletionProof) {
    return await handleDeletionProofRedirect({
      request: params.request,
      reply: params.reply,
      session: deletionProof,
      code: queryResult.data.code,
      error: queryResult.data.error,
      deps: params.deps,
    });
  }

  const session = params.deps.pendingAuthStore.getSessionByState(stateResult.data);
  if (!session || session.provider !== params.deps.providerName) {
    return sendErrorPage({
      reply: params.reply,
      statusCode: 410,
      title: "Sign-in request expired",
      message: "This sign-in request has expired or is no longer available. Please start again from Sesori.",
    });
  }

  if (queryResult.data.error) {
    return await handleProviderErrorCallback({
      reply: params.reply,
      pendingAuthStore: params.deps.pendingAuthStore,
      session,
      error: queryResult.data.error,
      errorDescription: queryResult.data.error_description,
    });
  }

  switch (session.status) {
    case PendingAuthStatus.Complete:
    case PendingAuthStatus.Consumed:
      return sendConfirmedPage({ reply: params.reply, clientType: session.clientType });
    case PendingAuthStatus.Denied:
      return sendDeniedPage({
        reply: params.reply,
        title: "Sign-in cancelled",
        message: "This sign-in request was cancelled. Return to Sesori to start again.",
      });
    case PendingAuthStatus.Expired:
      return sendErrorPage({
        reply: params.reply,
        statusCode: 410,
        title: "Sign-in request expired",
        message: "This sign-in request has expired. Please start again from Sesori.",
      });
    case PendingAuthStatus.Error:
      return sendErrorPage({
        reply: params.reply,
        statusCode: 400,
        title: "Sign-in failed",
        message: session.errorMessage ?? "This sign-in request could not be completed.",
      });
    case PendingAuthStatus.Pending:
    case PendingAuthStatus.AwaitingConfirmation:
      break;
  }

  // `code` is guaranteed non-empty here: the `superRefine` rule rejects the
  // request when both `code` and `error` are missing, and the `error` branch
  // above returned. Narrow explicitly to avoid a non-null assertion.
  const code = queryResult.data.code;
  if (!code) {
    return sendErrorPage({
      reply: params.reply,
      statusCode: 400,
      title: "Invalid sign-in callback",
      message: "The provider callback was missing the authorization code.",
    });
  }

  // A reload repeats the same code and gets its page again. Any other code goes through the provider first.
  const shown = params.deps.pendingAuthStore.findConfirmation({ tokenHash: session.tokenHash, code });
  if (shown) {
    return sendConfirmationPage({
      reply: params.reply,
      providerName: params.deps.providerName,
      ...shown,
    });
  }

  try {
    const result = await params.deps.authService.authenticateOAuth(
      params.deps.providerName,
      params.deps.providerClient,
      {
        code,
        codeVerifier: session.pkceVerifier,
        redirectUri: params.deps.callbackRedirectUri,
        clientId: params.deps.clientId,
        clientSecret: params.deps.clientSecret,
      },
    );

    // The provider's return can arrive twice at once; only the first one to get here shows the page for the first time.
    const isFirstReturn =
      params.deps.pendingAuthStore.getSessionByTokenHash(session.tokenHash)?.status === PendingAuthStatus.Pending;
    const staged = params.deps.pendingAuthStore.stageCompletion({
      tokenHash: session.tokenHash,
      code,
      tokens: {
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
      },
      user: result.user,
      accountStatus: result.accountStatus,
    });

    if (!staged) {
      return sendErrorPage({
        reply: params.reply,
        statusCode: 410,
        title: "Sign-in request expired",
        message: "This sign-in request expired before it could be confirmed. Please start again from Sesori.",
      });
    }

    if (isFirstReturn) {
      params.deps.signInStepService.record({
        step: SignInStep.ConfirmPageShown,
        provider: staged.session.provider,
        clientType: staged.session.clientType,
        account: result.accountStatus,
      });
    }

    return sendConfirmationPage({
      reply: params.reply,
      providerName: params.deps.providerName,
      ...staged,
    });
  } catch (err) {
    params.request.log.warn(
      { err, provider: params.deps.providerName, tokenHash: session.tokenHash },
      "oauth_exchange_failed",
    );
    // A return that fails leaves the page of an earlier, good one usable.
    if (
      params.deps.pendingAuthStore.getSessionByTokenHash(session.tokenHash)?.status !==
      PendingAuthStatus.AwaitingConfirmation
    ) {
      params.deps.pendingAuthStore.failSession({
        tokenHash: session.tokenHash,
        errorMessage: "oauth_exchange_failed",
      });
    }
    return sendErrorPage({
      reply: params.reply,
      statusCode: 502,
      title: "Sign-in failed",
      message: "Sesori could not finish the provider sign-in. Please return to the app and try again.",
    });
  }
}

async function handleProviderErrorCallback(params: {
  reply: FastifyReply;
  pendingAuthStore: PendingAuthStore;
  session: PendingAuthSession;
  error: string;
  errorDescription?: string;
}): Promise<FastifyReply> {
  if (params.session.status === PendingAuthStatus.Complete || params.session.status === PendingAuthStatus.Consumed) {
    return sendConfirmedPage({ reply: params.reply, clientType: params.session.clientType });
  }

  if (params.error === "access_denied") {
    params.pendingAuthStore.denySession(params.session.tokenHash);
    return sendDeniedPage({
      reply: params.reply,
      title: "Sign-in cancelled",
      message: "You cancelled this sign-in request. You can return to Sesori and try again.",
    });
  }

  // `errorDescription` originates from the OAuth provider's redirect URL and
  // is INTENTIONALLY surfaced to the end user (for debuggability). It is
  // HTML-escaped before rendering and truncated to bound page size.
  const safeMessage = truncateForDisplay(params.errorDescription ?? params.error, MAX_REFLECTED_ERROR_LENGTH);
  params.pendingAuthStore.failSession({
    tokenHash: params.session.tokenHash,
    errorMessage: safeMessage,
  });
  return sendErrorPage({
    reply: params.reply,
    statusCode: 400,
    title: "Sign-in failed",
    message: safeMessage,
  });
}

export async function handleProviderCallbackAction(params: {
  request: FastifyRequest;
  reply: FastifyReply;
  authService: AuthService;
  pendingAuthStore: PendingAuthStore;
  signInStepService: SignInStepService;
  deletionProofService: AccountDeletionProofService;
}): Promise<FastifyReply> {
  // Body-only parse: this route is POST and any state-changing query params
  // would be a security smell. The Fastify form-body parser is scoped to this
  // route so the body shape is `Record<string, unknown>` from URL-encoded
  // submissions, or a JSON object from `Content-Type: application/json`.
  const body = typeof params.request.body === "object" && params.request.body !== null ? params.request.body : {};
  const bodyResult = callbackActionBodySchema.safeParse(body);
  if (!bodyResult.success) {
    return sendErrorPage({
      reply: params.reply,
      statusCode: 400,
      title: "Invalid confirmation request",
      message: "The confirmation action was missing required information.",
    });
  }

  const stateResult = pendingStateSchema.safeParse(bodyResult.data.state);
  if (!stateResult.success) {
    return sendErrorPage({
      reply: params.reply,
      statusCode: 400,
      title: "Invalid confirmation request",
      message: "The sign-in request state was invalid.",
    });
  }

  const deletionProof = params.deletionProofService.findByState({ state: stateResult.data });
  if (deletionProof) {
    return await handleDeletionProofAction({
      reply: params.reply,
      deletionProofService: params.deletionProofService,
      session: deletionProof,
      confirmationToken: bodyResult.data.confirmationToken,
      isConfirmed: bodyResult.data.action === "confirm",
    });
  }

  const session = params.pendingAuthStore.getSessionByState(stateResult.data);
  if (!session) {
    return sendErrorPage({
      reply: params.reply,
      statusCode: 410,
      title: "Sign-in request expired",
      message: "This sign-in request has expired or is no longer available. Please start again from Sesori.",
    });
  }

  if (session.status === PendingAuthStatus.Complete || session.status === PendingAuthStatus.Consumed) {
    return sendConfirmedPage({ reply: params.reply, clientType: session.clientType });
  }

  if (session.status === PendingAuthStatus.Denied) {
    return sendDeniedPage({
      reply: params.reply,
      title: "Sign-in cancelled",
      message: "This sign-in request was already cancelled.",
    });
  }

  if (session.status === PendingAuthStatus.Error) {
    return sendErrorPage({
      reply: params.reply,
      statusCode: 400,
      title: "Sign-in failed",
      message: session.errorMessage ?? "This sign-in request could not be completed.",
    });
  }

  const isCurrentPage = params.pendingAuthStore.isCurrentConfirmation({
    tokenHash: session.tokenHash,
    confirmationToken: bodyResult.data.confirmationToken,
  });

  if (isCurrentPage && bodyResult.data.action === "deny") {
    params.pendingAuthStore.denySession(session.tokenHash);
    return sendDeniedPage({
      reply: params.reply,
      title: "Sign-in cancelled",
      message: "This sign-in request was cancelled. Return to Sesori and try again when you're ready.",
    });
  }

  const completedSession = isCurrentPage
    ? params.pendingAuthStore.confirmSession({
        tokenHash: session.tokenHash,
        signAccessToken: (user) => params.authService.signAccessToken(user),
      })
    : null;
  if (!completedSession) {
    return sendErrorPage({
      reply: params.reply,
      statusCode: 400,
      title: "This page is out of date",
      message: "Use the newest Sesori sign-in page in your browser, or return to Sesori and start again.",
    });
  }

  if (completedSession.accountStatus) {
    params.signInStepService.record({
      step: SignInStep.Confirmed,
      provider: completedSession.provider,
      clientType: completedSession.clientType,
      account: completedSession.accountStatus,
    });
  }

  return sendConfirmedPage({ reply: params.reply, clientType: completedSession.clientType });
}

function sendConfirmationPage(params: {
  reply: FastifyReply;
  providerName: OAuthProviderName;
  session: PendingAuthSession;
  user: UserProfile;
  confirmationToken: string;
}): FastifyReply {
  // Provider names are enum-bounded; encodeURIComponent is defense-in-depth so
  // a future contributor cannot accidentally introduce an open-action bug by
  // widening the enum to a user-influenced value.
  const formAction = `/auth/${encodeURIComponent(params.providerName)}/callback/confirm`;
  // GitHub shares an address only when it is public, so the user name stands in.
  const account = params.user.email ?? params.user.providerUsername;
  const form = (button: { action: ConfirmationAction; className: string; label: string }) => `
      <form method="POST" action="${escapeHtml(formAction)}">
        <input type="hidden" name="state" value="${escapeHtml(params.session.state)}" />
        <input type="hidden" name="confirmationToken" value="${escapeHtml(params.confirmationToken)}" />
        <button class="${button.className}" type="submit" name="action" value="${button.action}">${button.label}</button>
      </form>`;
  return params.reply
    .status(200)
    .header("Cache-Control", "no-store")
    .header("Content-Security-Policy", "frame-ancestors 'none'")
    .type("text/html; charset=utf-8")
    .send(
      renderPage({
        title: "One more step: confirm your Sesori sign-in",
        body: `<h1>One more step</h1>
      <p class="lead">You're not signed in yet. Press Confirm to finish.</p>
      ${renderRequestingDeviceHtml(params.session, { withoutDevice: (typeLabel) => `A ${typeLabel} is requesting to sign in.` })}
      ${account ? `<p>Signing in as <strong>${escapeHtml(account)}</strong></p>` : ""}
      <p>Only confirm if you just started this sign-in on the device above.</p>${form({ action: "confirm", className: "big", label: "Confirm" })}${form({ action: "deny", className: "small", label: "Cancel" })}`,
      }),
    );
}

function truncateForDisplay(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  // Split on grapheme/UTF-16 code-point boundaries so we don't leave an
  // unpaired surrogate at the slice point if the input contains emoji.
  const truncated = Array.from(value).slice(0, maxLength).join("");
  return `${truncated}…`;
}

/**
 * Registers the `/auth/{provider}/callback/confirm` POST endpoint inside an
 * encapsulated Fastify plugin scope. The `application/x-www-form-urlencoded`
 * parser is registered ONLY within this scope so other endpoints continue to
 * accept JSON bodies exclusively (AR-3 / DC-9).
 */
export async function registerProviderConfirmRoute(
  fastify: FastifyInstance,
  options: {
    providerName: OAuthProviderName;
    authService: AuthService;
    pendingAuthStore: PendingAuthStore;
    signInStepService: SignInStepService;
    deletionProofService: AccountDeletionProofService;
  },
): Promise<void> {
  const plugin: FastifyPluginAsync = async (scope) => {
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
      try {
        const params = new URLSearchParams(body as string);
        const result: Record<string, string> = {};
        for (const [key, value] of params) {
          result[key] = value;
        }
        done(null, result);
      } catch (err) {
        done(err as Error);
      }
    });

    scope.post(`/auth/${options.providerName}/callback/confirm`, async (request, reply) => {
      return await handleProviderCallbackAction({
        request,
        reply,
        authService: options.authService,
        pendingAuthStore: options.pendingAuthStore,
        signInStepService: options.signInStepService,
        deletionProofService: options.deletionProofService,
      });
    });
  };

  await fastify.register(plugin);
}

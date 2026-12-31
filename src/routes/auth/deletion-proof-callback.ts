/** The browser pages of a deletion proof. The provider returns to the same addresses as for a sign-in. */
import type { FastifyReply, FastifyRequest } from "fastify";
import type { OAuthClient } from "../../clients/auth/oauth-client.js";
import { DeletionProofStatus } from "../../models/account-deletion.js";
import type {
  AccountDeletionProofService,
  DeletionProofSession,
} from "../../services/account-deletion-proof-service.js";
import type { OAuthProviderName } from "../../types/oauth.js";
import { escapeHtml, renderPage, renderRequestingDeviceHtml, whereToGoOn } from "./pages.js";

export async function handleDeletionProofRedirect(args: {
  request: FastifyRequest;
  reply: FastifyReply;
  session: DeletionProofSession;
  code: string | undefined;
  error: string | undefined;
  deps: {
    providerName: OAuthProviderName;
    providerClient: OAuthClient;
    deletionProofService: AccountDeletionProofService;
    clientId: string;
    clientSecret?: string;
    callbackRedirectUri: string;
  };
}): Promise<FastifyReply> {
  const { reply, session, code, deps } = args;
  if (args.error === "access_denied" || args.error === "user_cancelled_authorize") {
    deps.deletionProofService.deny({ session });
  } else if (args.error || !code || session.provider !== deps.providerName) {
    deps.deletionProofService.fail({ session });
  } else {
    await deps.deletionProofService.handleProviderReturn({
      session,
      code,
      clientId: deps.clientId,
      authenticate: () =>
        deps.providerClient.authenticateForDeletion({
          code,
          codeVerifier: session.pkceVerifier,
          redirectUri: deps.callbackRedirectUri,
          clientId: deps.clientId,
          clientSecret: deps.clientSecret,
        }),
    });
  }
  return (await deps.deletionProofService.isDeleted({ session }))
    ? sendDeletedPage({ reply })
    : sendCurrentPage({ reply, session });
}

export async function handleDeletionProofAction(args: {
  reply: FastifyReply;
  deletionProofService: AccountDeletionProofService;
  session: DeletionProofSession;
  confirmationToken: string;
  isConfirmed: boolean;
}): Promise<FastifyReply> {
  const { reply, deletionProofService, session, confirmationToken } = args;
  const isAccepted = args.isConfirmed
    ? deletionProofService.confirm({ session, confirmationToken })
    : deletionProofService.cancel({ session, confirmationToken });
  if (await deletionProofService.isDeleted({ session })) {
    return sendDeletedPage({ reply });
  }
  if (!isAccepted && session.status === DeletionProofStatus.Pending) {
    return sendNotDeletedPage({ reply, statusCode: 400 });
  }
  return sendCurrentPage({ reply, session });
}

function sendCurrentPage(args: { reply: FastifyReply; session: DeletionProofSession }): FastifyReply {
  const { reply, session } = args;
  switch (session.status) {
    case DeletionProofStatus.Pending:
      return sendDeletePage({ reply, session });
    case DeletionProofStatus.Complete:
      return sendPage({
        reply,
        statusCode: 200,
        title: "Confirmed",
        body: `<p class="lead">Go back to Sesori to finish.</p>
      ${whereToGoOn({ clientType: session.clientType }).link}`,
      });
    case DeletionProofStatus.DifferentAccount:
      return sendPage({
        reply,
        statusCode: 200,
        title: "That's a different account",
        body: `<p class="lead">Go back to Sesori and sign in with the right one.</p>`,
      });
    case DeletionProofStatus.Denied:
      return sendNotDeletedPage({ reply, statusCode: 200 });
    case DeletionProofStatus.Error:
      return sendNotDeletedPage({ reply, statusCode: 502 });
  }
}

function sendDeletePage(args: { reply: FastifyReply; session: DeletionProofSession }): FastifyReply {
  const { reply, session } = args;
  const action = `/auth/${encodeURIComponent(session.provider)}/callback/confirm`;
  const button = (params: { action: "confirm" | "deny"; className: string; label: string }) => `
      <form method="POST" action="${escapeHtml(action)}">
        <input type="hidden" name="state" value="${escapeHtml(session.state)}" />
        <input type="hidden" name="confirmationToken" value="${escapeHtml(session.confirmationToken)}" />
        <button class="${params.className}" type="submit" name="action" value="${params.action}">${params.label}</button>
      </form>`;
  return sendPage({
    reply,
    statusCode: 200,
    title: "Delete your account?",
    body: `<p class="lead">You can't undo this.</p>
      ${renderRequestingDeviceHtml(session, { withoutDevice: (typeLabel) => `Requested on: ${typeLabel}` })}
      ${session.accountName ? `<p>Sesori account: <strong>${escapeHtml(session.accountName)}</strong></p>` : ""}
      <p>Only continue if you just started this on the device above.</p>${button({ action: "confirm", className: "big danger", label: "Delete account" })}${button({ action: "deny", className: "small", label: "Cancel" })}`,
  });
}

function sendDeletedPage(args: { reply: FastifyReply }): FastifyReply {
  return sendPage({
    ...args,
    statusCode: 200,
    title: "Account deleted",
    body: `<p class="lead">You can close this page.</p>`,
  });
}

function sendNotDeletedPage(args: { reply: FastifyReply; statusCode: number }): FastifyReply {
  return sendPage({ ...args, title: "Not deleted", body: `<p class="lead">Your account is still there.</p>` });
}

/** `body` is HTML: callers escape every value they put in. */
function sendPage(args: { reply: FastifyReply; statusCode: number; title: string; body: string }): FastifyReply {
  return args.reply
    .status(args.statusCode)
    .header("Cache-Control", "no-store")
    .header("Content-Security-Policy", "frame-ancestors 'none'")
    .type("text/html; charset=utf-8")
    .send(
      renderPage({ title: escapeHtml(args.title), body: `<h1>${escapeHtml(args.title)}</h1>\n      ${args.body}` }),
    );
}

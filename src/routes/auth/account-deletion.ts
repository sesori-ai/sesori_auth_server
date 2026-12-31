/**
 * Deleting an account from the apps: one of three proofs gives a pass, and the pass deletes the account.
 * Every route needs the access token of the account; the account id is never sent.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import type { Config } from "../../config.js";
import { AccountDeletionRefusedError, BadRequestError, UnauthenticatedError } from "../../lib/errors.js";
import type { ClientIpRequest } from "../../lib/client-ip.js";
import { createRequestCloseSignal, isClientConnectionOpen } from "../../lib/request-close-signal.js";
import { buildAccountRateLimitKey } from "../../middleware/account-rate-limit-key.js";
import {
  AccountDeletionRefusal,
  appleDeletionProofBodySchema,
  type BrowserDeletionProofReply,
  deleteAccountBodySchema,
  type DeleteAccountReply,
  type DeletionPassReply,
  DeletionProofStatus,
  type DeletionProofStatusReply,
  passwordDeletionProofBodySchema,
} from "../../models/account-deletion.js";
import type { AccountDeletionProofService } from "../../services/account-deletion-proof-service.js";
import type { AppleNativeVerifier } from "../../services/apple-native-verifier.js";
import { PendingAuthStore } from "../../services/pending-auth-store.js";
import type { TokenService } from "../../services/token-service.js";
import {
  buildProviderAuthUrl,
  createOAuthSecrets,
  parseOAuthPendingInitBody,
  parseSessionTokenHeader,
} from "./init.js";

const PASSWORD_ATTEMPTS_PER_MINUTE = 5;

export type AccountDeletionRouteOptions = {
  config: Config;
  deletionProofService: AccountDeletionProofService;
  appleNativeVerifier: AppleNativeVerifier;
  tokenService: TokenService;
  resolveClientIp: (request: ClientIpRequest) => string;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
};

export const accountDeletionRoutes: FastifyPluginAsync<AccountDeletionRouteOptions> = async (fastify, opts) => {
  const { config, deletionProofService, requireAuth } = opts;

  fastify.post<{ Reply: BrowserDeletionProofReply }>(
    "/auth/account-deletion/browser",
    { preHandler: requireAuth },
    async (request) => {
      const userId = requireUserId({ request });
      const { clientType, device } = parseOAuthPendingInitBody(request.body);
      const tokenHash = PendingAuthStore.hashToken(parseSessionTokenHeader(request.headers["x-sesori-session-token"]));
      const { pkceVerifier, codeChallenge, state } = createOAuthSecrets();
      const { provider, expiresIn } = await deletionProofService.startInBrowser({
        userId,
        tokenHash,
        state,
        pkceVerifier,
        clientType,
        device,
      });
      const authUrl = buildProviderAuthUrl({ config, provider, state, codeChallenge, choosesAccount: true });
      return { authUrl: authUrl.toString(), expiresIn };
    },
  );

  fastify.get<{ Reply: DeletionProofStatusReply }>(
    "/auth/account-deletion/browser/status",
    { preHandler: requireAuth },
    async (request, reply) => {
      const session = await deletionProofService.waitForResult({
        userId: requireUserId({ request }),
        tokenHash: PendingAuthStore.hashToken(parseSessionTokenHeader(request.headers["x-sesori-session-token"])),
        timeoutMs: config.PENDING_AUTH_POLL_TIMEOUT_MS,
        abortSignal: createRequestCloseSignal({ request, reply }),
      });
      if (!isClientConnectionOpen({ request, reply })) {
        return reply.hijack();
      }
      if (!session) {
        return { status: DeletionProofStatus.Expired };
      }
      switch (session.status) {
        case DeletionProofStatus.Pending:
          if (deletionProofService.isShuttingDown) {
            return reply.status(503).send({ status: DeletionProofStatus.Error, message: "service_restarting" });
          }
          return { status: session.status };
        case DeletionProofStatus.Complete:
          return session.pass ? { status: session.status, ...session.pass } : { status: DeletionProofStatus.Error };
        case DeletionProofStatus.DifferentAccount:
        case DeletionProofStatus.Denied:
        case DeletionProofStatus.Error:
          return { status: session.status };
      }
    },
  );

  fastify.post<{ Reply: DeletionPassReply }>(
    "/auth/account-deletion/apple",
    { preHandler: requireAuth },
    async (request) => {
      const userId = requireUserId({ request });
      const body = parseBody({ schema: appleDeletionProofBodySchema, request });
      const clientId = config.APPLE_IOS_CLIENT_ID;
      const identity = await opts.appleNativeVerifier
        .verifyIdToken(body.idToken, clientId, body.nonce)
        .catch((error: unknown) => {
          // 401 would tell the app that its own access token is over.
          throw error instanceof UnauthenticatedError
            ? new AccountDeletionRefusedError({ refusal: AccountDeletionRefusal.ProofRejected })
            : error;
        });
      return deletionProofService.proveWithApple({
        userId,
        identity,
        clientId,
        authorizationCode: body.authorizationCode ?? null,
      });
    },
  );

  fastify.post<{ Reply: DeletionPassReply }>(
    "/auth/account-deletion/password",
    {
      preHandler: requireAuth,
      config: {
        rateLimit: {
          max: PASSWORD_ATTEMPTS_PER_MINUTE,
          timeWindow: "1 minute",
          keyGenerator: buildAccountRateLimitKey(opts.tokenService, opts.resolveClientIp),
        },
      },
    },
    async (request) =>
      deletionProofService.proveWithPassword({
        userId: requireUserId({ request }),
        ...parseBody({ schema: passwordDeletionProofBodySchema, request }),
      }),
  );

  fastify.post<{ Reply: DeleteAccountReply }>(
    "/auth/account-deletion",
    { preHandler: requireAuth },
    async (request) => ({
      status: "deleted",
      appleAccess: await deletionProofService.deleteAccount({
        userId: requireUserId({ request }),
        ...parseBody({ schema: deleteAccountBodySchema, request }),
      }),
    }),
  );
};

function requireUserId(args: { request: FastifyRequest }): string {
  if (!args.request.user) {
    throw new UnauthenticatedError();
  }
  return args.request.user.userId.toString();
}

function parseBody<T>(args: { schema: z.ZodType<T>; request: FastifyRequest }): T {
  const result = args.schema.safeParse(args.request.body);
  if (!result.success) {
    throw new BadRequestError({ debugMessage: "Invalid request body", nestedError: result.error.issues });
  }
  return result.data;
}

import { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { BadRequestError, NotFoundError } from "../lib/errors.js";
import type { RefreshBody, AuthTokensReply, MeReply, SuccessReply } from "../models/api.js";
import type { AuthService } from "../services/auth-service.js";
import type { BridgeService } from "../services/bridge-service.js";
import type { TokenService } from "../services/token-service.js";
import { FastifyRequest } from "fastify/types/request.js";

export const REFRESH_MAX_PER_MINUTE = 30;

const refreshBodySchema = z.object({
  refreshToken: z.string(),
});

export type TokenRouteOptions = {
  authService: AuthService;
  bridgeService: BridgeService;
  tokenService: TokenService;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
};

export const tokenRoutes: FastifyPluginAsync<TokenRouteOptions> = async (fastify, opts) => {
  const { authService, bridgeService, tokenService, requireAuth } = opts;

  // A healthy client refreshes a few times an hour, so a per-IP cap well under
  // the global 100/min stops a client stuck retrying a dead refresh token while
  // leaving room for many devices behind one NAT.
  fastify.post<{ Body: RefreshBody; Reply: AuthTokensReply }>(
    "/auth/refresh",
    { config: { rateLimit: { max: REFRESH_MAX_PER_MINUTE, timeWindow: "1 minute" } } },
    async (request) => {
      const bodyResult = refreshBodySchema.safeParse(request.body);
      if (!bodyResult.success) {
        throw new BadRequestError({ debugMessage: "Invalid request body", nestedError: bodyResult.error.issues });
      }

      return await authService.refreshAuthTokens(bodyResult.data.refreshToken);
    },
  );

  fastify.get<{ Reply: MeReply }>("/auth/me", { preHandler: requireAuth }, async (request) => {
    const [profile, bridges] = await Promise.all([
      authService.findUserAuthProfile(request.user!.userId),
      bridgeService.listForUser(request.user!.userId),
    ]);
    if (!profile) {
      throw new NotFoundError({ debugMessage: "User not found" });
    }

    return { user: profile, bridges, accountDeletion: true };
  });

  fastify.post<{ Body: void; Reply: SuccessReply }>("/auth/logout", { preHandler: requireAuth }, async (request) => {
    await authService.logoutUser(request.user!.userId);
    return { success: true };
  });

  fastify.post<{ Body: void; Reply: SuccessReply }>("/auth/revoke", { preHandler: requireAuth }, async (request) => {
    await authService.revoke(request.user!.userId);
    return { success: true };
  });

  fastify.get<{ Reply: string }>("/auth/public-key", async (_request, reply) => {
    const key = tokenService.getPublicKey();
    reply.type("text/plain").send(key);
  });
};

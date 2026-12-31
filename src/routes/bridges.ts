import { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { BadRequestError, NotFoundError, UnauthenticatedError, safeErrorDetails } from "../lib/errors.js";
import {
  registerBridgeBodySchema,
  renameBridgeBodySchema,
  bridgeIdPathParamSchema,
  type BridgeSummary,
  type BridgesListReply,
} from "../models/api.js";
import type { BridgeService } from "../services/bridge-service.js";
import type { ActivationService } from "../services/activation-service.js";

function getUserId(request: FastifyRequest): string {
  if (!request.user) throw new UnauthenticatedError();
  return request.user.userId;
}

export type BridgeRouteOptions = {
  bridgeService: BridgeService;
  activationService: ActivationService;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
};

export const bridgeRoutes: FastifyPluginAsync<BridgeRouteOptions> = async (fastify, opts) => {
  const { bridgeService, activationService, requireAuth } = opts;

  // Idempotent registration: an optional bridgeId that matches a non-revoked
  // bridge owned by the caller updates that bridge (200); otherwise a non-null
  // hostKey matching one of the caller's non-revoked bridges updates that
  // bridge (200); otherwise a new bridge is minted server-side (201).
  fastify.post<{ Body: unknown; Reply: BridgeSummary }>(
    "/auth/bridges",
    { preHandler: requireAuth },
    async (request, reply) => {
      const bodyResult = registerBridgeBodySchema.safeParse(request.body);
      if (!bodyResult.success) {
        throw new BadRequestError({ debugMessage: "Invalid request body", nestedError: bodyResult.error.issues });
      }

      const userId = getUserId(request);
      const { bridge, created } = await bridgeService.registerForUser(userId, bodyResult.data);
      try {
        await activationService.recordBridgeSetup(userId, new Date(bridge.addedAt));
      } catch (error) {
        console.warn("[ActivationService] Failed to record bridge setup", { userId, ...safeErrorDetails({ error }) });
      }
      reply.status(created ? 201 : 200);
      return bridge;
    },
  );

  fastify.get<{ Reply: BridgesListReply }>("/auth/bridges", { preHandler: requireAuth }, async (request) => {
    const userId = getUserId(request);
    const bridges = await bridgeService.listForUser(userId);
    return { bridges };
  });

  fastify.patch<{ Params: { bridgeId: string }; Body: unknown; Reply: BridgeSummary }>(
    "/auth/bridges/:bridgeId",
    { preHandler: requireAuth },
    async (request) => {
      const paramResult = bridgeIdPathParamSchema.safeParse(request.params.bridgeId);
      if (!paramResult.success) {
        throw new BadRequestError({ debugMessage: "Invalid bridgeId", nestedError: paramResult.error.issues });
      }

      const bodyResult = renameBridgeBodySchema.safeParse(request.body);
      if (!bodyResult.success) {
        throw new BadRequestError({ debugMessage: "Invalid request body", nestedError: bodyResult.error.issues });
      }

      const userId = getUserId(request);
      return bridgeService.renameForUser({
        userId,
        bridgeId: paramResult.data,
        nickname: bodyResult.data.nickname,
      });
    },
  );

  fastify.delete<{ Params: { bridgeId: string }; Reply: { ok: true } }>(
    "/auth/bridges/:bridgeId",
    { preHandler: requireAuth },
    async (request) => {
      const paramResult = bridgeIdPathParamSchema.safeParse(request.params.bridgeId);
      if (!paramResult.success) {
        throw new BadRequestError({ debugMessage: "Invalid bridgeId", nestedError: paramResult.error.issues });
      }

      const userId = getUserId(request);
      const revoked = await bridgeService.revokeForUser(userId, paramResult.data);
      if (!revoked) {
        throw new NotFoundError({ debugMessage: "Bridge not found or already revoked" });
      }
      return { ok: true };
    },
  );
};

import { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { BadRequestError, UnauthenticatedError, safeErrorDetails } from "../lib/errors.js";
import type { ClientIpRequest } from "../lib/client-ip.js";
import { buildAccountRateLimitKey } from "../middleware/account-rate-limit-key.js";
import { generateMetadataBodySchema, recordFirstSessionBodySchema } from "../models/api.js";
import type { GenerateMetadataBody, GenerateMetadataReply, RecordFirstSessionBody } from "../models/api.js";
import type { SessionMetadataService } from "../services/session-metadata-service.js";
import type { ActivationService } from "../services/activation-service.js";
import type { TokenService } from "../services/token-service.js";

const METADATA_RATE_LIMIT = {
  max: 5,
  timeWindow: "1 minute",
  keyGenerator: (request: FastifyRequest) => request.headers.authorization ?? request.ip,
};

export type SessionRouteOptions = {
  sessionMetadataService: SessionMetadataService;
  activationService: ActivationService;
  tokenService: TokenService;
  resolveClientIp: (request: ClientIpRequest) => string;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
};

export const sessionRoutes: FastifyPluginAsync<SessionRouteOptions> = async (fastify, opts) => {
  const { sessionMetadataService, activationService, tokenService, resolveClientIp, requireAuth } = opts;

  // A bridge calls it once per account per run, retrying only after a failure on a later reply.
  const firstSessionRateLimit = {
    max: 10,
    timeWindow: "1 minute",
    keyGenerator: buildAccountRateLimitKey(tokenService, resolveClientIp),
  };

  fastify.post<{ Body: GenerateMetadataBody; Reply: GenerateMetadataReply }>(
    "/sessions/generate-metadata",
    { preHandler: requireAuth, config: { rateLimit: METADATA_RATE_LIMIT } },
    async (request) => {
      const bodyResult = generateMetadataBodySchema.safeParse(request.body);
      if (!bodyResult.success) {
        throw new BadRequestError({ debugMessage: "Invalid request body", nestedError: bodyResult.error.issues });
      }

      const userId = getUserId({ request });
      const { bridgeId } = bodyResult.data;
      try {
        await activationService.recordFirstSession({ userId });
        if (bridgeId) {
          await activationService.recordBridgeFirstSession({ userId, bridgeId });
        }
      } catch (error) {
        console.warn("[ActivationService] Failed to record first session", { userId, ...safeErrorDetails({ error }) });
      }

      return sessionMetadataService.generateMetadata({
        userId,
        firstMessage: bodyResult.data.firstMessage,
      });
    },
  );

  // Records the first-session activation milestone. 2.0 bridges call it when Sesori first replies to a message the
  // user sent, once per account per run; 1.x bridges record it through generate-metadata above. Idempotent: the earliest time stands.
  // A failure answers with an error so the bridge retries on a later reply.
  fastify.post<{ Body: RecordFirstSessionBody }>(
    "/sessions/first-session",
    { preHandler: requireAuth, config: { rateLimit: firstSessionRateLimit } },
    async (request, reply) => {
      const bodyResult = recordFirstSessionBodySchema.safeParse(request.body);
      if (!bodyResult.success) {
        throw new BadRequestError({ debugMessage: "Invalid request body", nestedError: bodyResult.error.issues });
      }

      const userId = getUserId({ request });
      const { bridgeId } = bodyResult.data;
      await activationService.recordFirstSession({ userId });
      if (bridgeId) {
        await activationService.recordBridgeFirstSession({ userId, bridgeId });
      }
      return reply.status(204).send();
    },
  );
};

function getUserId(input: { request: FastifyRequest }): string {
  if (!input.request.user) {
    throw new UnauthenticatedError();
  }
  return input.request.user.userId.toString();
}

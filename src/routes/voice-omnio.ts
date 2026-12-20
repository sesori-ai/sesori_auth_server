import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { BadRequestError, ForbiddenError, UnauthenticatedError } from "../lib/errors.js";
import type { ClientIpRequest } from "../lib/client-ip.js";
import { buildAccountRateLimitKey } from "../middleware/account-rate-limit-key.js";
import { omnioInteractionBodySchema, voiceSummaryBodySchema } from "../models/voice-omnio.js";
import type {
  OmnioAccessReply,
  OmnioInteractionBody,
  OmnioInteractionReply,
  VoiceSummaryBody,
  VoiceSummaryReply,
} from "../models/voice-omnio.js";
import type { OmnioAccessPolicy } from "../services/omnio-access-policy.js";
import type { OmnioInteractionService } from "../services/omnio-interaction-service.js";
import type { TokenService } from "../services/token-service.js";
import type { VoiceSummaryService } from "../services/voice-summary-service.js";

const OMNIO_INTERACTIONS_MAX_PER_MINUTE = 6;
const VOICE_SUMMARY_MAX_PER_MINUTE = 10;

export type VoiceOmnioServices = {
  accessPolicy: OmnioAccessPolicy;
  /** Null without a US-region Soniox key: access then answers not allowed, and interactions is not registered. */
  omnioInteractionService: OmnioInteractionService | null;
  voiceSummaryService: VoiceSummaryService;
};

export type VoiceOmnioRouteOptions = VoiceOmnioServices & {
  tokenService: TokenService;
  resolveClientIp: (request: ClientIpRequest) => string;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
};

/**
 * Routes for the Omnio voice test (plan voice-omnio). Every route is allowlisted per account: the phone's dev switch
 * hides the feature, and these checks are what keep everyone else off the Soniox and OpenAI keys.
 */
export const voiceOmnioRoutes: FastifyPluginAsync<VoiceOmnioRouteOptions> = async (fastify, opts) => {
  const { accessPolicy, omnioInteractionService, voiceSummaryService, requireAuth } = opts;
  const keyGenerator = buildAccountRateLimitKey(opts.tokenService, opts.resolveClientIp);

  async function requireAllowedUserId(args: { request: FastifyRequest }): Promise<string> {
    if (!args.request.user) {
      throw new UnauthenticatedError();
    }

    const userId = args.request.user.userId.toString();
    if (!(await accessPolicy.isAllowed({ userId }))) {
      throw new ForbiddenError({ debugMessage: "Account is not allowlisted for the Omnio voice test" });
    }

    return userId;
  }

  // The phone shows the dev switch only when this says allowed, which needs a working Omnio setup too.
  fastify.get<{ Reply: OmnioAccessReply }>("/voice/omnio/access", { preHandler: requireAuth }, async (request) => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }

    const userId = request.user.userId.toString();
    return { allowed: omnioInteractionService !== null && (await accessPolicy.isAllowed({ userId })) };
  });

  if (omnioInteractionService) {
    fastify.post<{ Body: OmnioInteractionBody; Reply: OmnioInteractionReply }>(
      "/voice/omnio/interactions",
      {
        preHandler: requireAuth,
        config: { rateLimit: { max: OMNIO_INTERACTIONS_MAX_PER_MINUTE, timeWindow: "1 minute", keyGenerator } },
      },
      async (request) => {
        const userId = await requireAllowedUserId({ request });
        const bodyResult = omnioInteractionBodySchema.safeParse(request.body);
        if (!bodyResult.success) {
          throw new BadRequestError({ debugMessage: "Invalid request body", nestedError: bodyResult.error.issues });
        }

        return omnioInteractionService.createInteraction({ userId, primer: bodyResult.data.primer });
      },
    );
  }

  fastify.post<{ Body: VoiceSummaryBody; Reply: VoiceSummaryReply }>(
    "/sessions/voice-summary",
    {
      preHandler: requireAuth,
      config: { rateLimit: { max: VOICE_SUMMARY_MAX_PER_MINUTE, timeWindow: "1 minute", keyGenerator } },
    },
    async (request) => {
      const userId = await requireAllowedUserId({ request });
      const bodyResult = voiceSummaryBodySchema.safeParse(request.body);
      if (!bodyResult.success) {
        throw new BadRequestError({ debugMessage: "Invalid request body", nestedError: bodyResult.error.issues });
      }

      return voiceSummaryService.generateSummary({ userId, transcript: bodyResult.data.transcript });
    },
  );
};

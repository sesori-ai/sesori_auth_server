import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { ForbiddenError, UnauthenticatedError } from "../lib/errors.js";
import type { OpenAccountDeletionsReply } from "../models/account-deletion.js";
import type { ServerFailuresReply } from "../models/server-failure.js";
import type { SignInStepsReply } from "../models/sign-in-step.js";
import type { AccountDeletionService } from "../services/account-deletion-service.js";
import type { ServerFailureService } from "../services/server-failure-service.js";
import type { SignInStepService } from "../services/sign-in-step-service.js";

export type ServerFailureRouteOptions = {
  accountDeletionService: AccountDeletionService;
  serverFailureService: ServerFailureService;
  signInStepService: SignInStepService;
  readerUserIds: readonly string[];
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
};

export const serverFailureRoutes: FastifyPluginAsync<ServerFailureRouteOptions> = async (fastify, opts) => {
  const requireReader = async (request: FastifyRequest): Promise<void> => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }

    if (!opts.readerUserIds.includes(request.user.userId.toString())) {
      throw new ForbiddenError({ debugMessage: "Account may not read server counts" });
    }
  };
  const preHandler = [opts.requireAuth, requireReader];

  fastify.get<{ Reply: ServerFailuresReply }>("/auth/server-failures", { preHandler }, async () => ({
    failures: await opts.serverFailureService.list(),
  }));

  fastify.get<{ Reply: SignInStepsReply }>("/auth/sign-in-steps", { preHandler }, async () => ({
    steps: await opts.signInStepService.list(),
  }));

  fastify.get<{ Reply: OpenAccountDeletionsReply }>("/auth/account-deletions/open", { preHandler }, () =>
    opts.accountDeletionService.countOpen(),
  );
};

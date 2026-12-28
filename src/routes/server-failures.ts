import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { ForbiddenError, UnauthenticatedError } from "../lib/errors.js";
import type { ServerFailuresReply } from "../models/server-failure.js";
import type { ServerFailureService } from "../services/server-failure-service.js";

export type ServerFailureRouteOptions = {
  serverFailureService: ServerFailureService;
  readerUserIds: readonly string[];
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
};

export const serverFailureRoutes: FastifyPluginAsync<ServerFailureRouteOptions> = async (fastify, opts) => {
  fastify.get<{ Reply: ServerFailuresReply }>(
    "/auth/server-failures",
    { preHandler: opts.requireAuth },
    async (request) => {
      if (!request.user) {
        throw new UnauthenticatedError();
      }

      if (!opts.readerUserIds.includes(request.user.userId.toString())) {
        throw new ForbiddenError({ debugMessage: "Account may not read server failures" });
      }

      return { failures: await opts.serverFailureService.list() };
    },
  );
};

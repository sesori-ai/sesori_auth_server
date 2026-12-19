import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { UnauthenticatedError } from "../lib/errors.js";
import type { DesktopLinkEmailReply } from "../models/api.js";
import type { DesktopLinkEmailService } from "../services/desktop-link-email-service.js";

export type DesktopLinkEmailRouteOptions = {
  desktopLinkEmailService: DesktopLinkEmailService;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
};

export const desktopLinkEmailRoutes: FastifyPluginAsync<DesktopLinkEmailRouteOptions> = async (fastify, opts) => {
  const { desktopLinkEmailService, requireAuth } = opts;

  // No body: the recipient is always the signed-in account's own address.
  // The per-account daily cap lives in the service, backed by MongoDB.
  fastify.post<{ Reply: DesktopLinkEmailReply }>(
    "/desktop-link/email",
    { preHandler: requireAuth },
    async (request) => {
      if (!request.user) {
        throw new UnauthenticatedError();
      }

      return desktopLinkEmailService.send({ userId: request.user.userId });
    },
  );
};

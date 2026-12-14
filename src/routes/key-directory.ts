import { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { BadRequestError, UnauthenticatedError } from "../lib/errors.js";
import { bridgeIdPathParamSchema, type BridgeSummary, type SuccessReply } from "../models/api.js";
import {
  deviceKeyBodySchema,
  refreshTokenCredentialSchema,
  setBridgeIdentityKeyBodySchema,
  type DeviceKeySummary,
  type DeviceKeysListReply,
} from "../models/key-directory.js";
import type { AuthService } from "../services/auth-service.js";
import type { BridgeService } from "../services/bridge-service.js";
import type { DeviceKeyService } from "../services/device-key-service.js";

export type KeyDirectoryRouteOptions = {
  authService: AuthService;
  bridgeService: BridgeService;
  deviceKeyService: DeviceKeyService;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
};

// The key directory behind the authenticated relay handshake. Writes are
// authorized only by the refresh token in the body, never by the bearer access
// token the relay sees, and take the account from that refresh token. These
// routes share the global rate limit, like POST /auth/refresh.
export const keyDirectoryRoutes: FastifyPluginAsync<KeyDirectoryRouteOptions> = async (fastify, opts) => {
  const { authService, bridgeService, deviceKeyService, requireAuth } = opts;

  // Credential first, so a request without a valid refresh token is a 401
  // whatever else its body holds.
  async function userIdFromRefreshToken(body: unknown): Promise<string> {
    const credential = refreshTokenCredentialSchema.safeParse(body);
    if (!credential.success) {
      throw new UnauthenticatedError({ debugMessage: "Refresh token required for key directory writes" });
    }

    const { userId } = await authService.verifyRefreshToken({ refreshToken: credential.data.refreshToken });
    return userId;
  }

  // Sets or replaces (reinstall) the identity key of a non-revoked bridge the
  // refresh token's account owns; 404 otherwise. There is no way to clear one.
  fastify.put<{ Params: { bridgeId: string }; Body: unknown; Reply: BridgeSummary }>(
    "/auth/bridges/:bridgeId/identity-key",
    async (request) => {
      const userId = await userIdFromRefreshToken(request.body);
      const paramResult = bridgeIdPathParamSchema.safeParse(request.params.bridgeId);
      if (!paramResult.success) {
        throw new BadRequestError({ debugMessage: "Invalid bridgeId", nestedError: paramResult.error.issues });
      }

      const bodyResult = setBridgeIdentityKeyBodySchema.safeParse(request.body);
      if (!bodyResult.success) {
        throw new BadRequestError({ debugMessage: "Invalid request body", nestedError: bodyResult.error.issues });
      }

      return bridgeService.setIdentityKeyForUser({
        userId,
        bridgeId: paramResult.data,
        identityKey: bodyResult.data.identityKey,
      });
    },
  );

  // Idempotent per account and key.
  fastify.post<{ Body: unknown; Reply: DeviceKeySummary }>("/auth/device-keys", async (request) => {
    const userId = await userIdFromRefreshToken(request.body);
    const bodyResult = deviceKeyBodySchema.safeParse(request.body);
    if (!bodyResult.success) {
      throw new BadRequestError({ debugMessage: "Invalid request body", nestedError: bodyResult.error.issues });
    }

    return deviceKeyService.enroll({ userId, publicKey: bodyResult.data.publicKey });
  });

  // Apps call this at logout, before /auth/logout. Idempotent: deleting a key
  // that is not enrolled also succeeds.
  fastify.post<{ Body: unknown; Reply: SuccessReply }>("/auth/device-keys/delete", async (request) => {
    const userId = await userIdFromRefreshToken(request.body);
    const bodyResult = deviceKeyBodySchema.safeParse(request.body);
    if (!bodyResult.success) {
      throw new BadRequestError({ debugMessage: "Invalid request body", nestedError: bodyResult.error.issues });
    }

    await deviceKeyService.delete({ userId, publicKey: bodyResult.data.publicKey });
    return { success: true };
  });

  // Public keys are harmless to read, so the access token is enough.
  fastify.get<{ Reply: DeviceKeysListReply }>("/auth/device-keys", { preHandler: requireAuth }, async (request) => {
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    return deviceKeyService.listForUser({ userId: request.user.userId });
  });
};

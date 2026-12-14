import { z } from "zod";

const ED25519_PUBLIC_KEY_BYTES = 32;

// An Ed25519 public key as canonical standard base64 with padding (44
// characters for 32 bytes). Canonical form is required so one key has exactly
// one stored spelling, which the unique { userId, publicKey } index relies on.
export const ed25519PublicKeySchema = z
  .string()
  .length(44)
  .refine(
    (value) => {
      const bytes = Buffer.from(value, "base64");
      return bytes.length === ED25519_PUBLIC_KEY_BYTES && bytes.toString("base64") === value;
    },
    { message: "must be a canonical base64 32-byte Ed25519 public key" },
  );

// Every key write is authorized by the account's refresh token, which the
// relay never sees; an access token alone can never add, replace or delete a
// key. Parsed on its own so a missing credential answers 401, not 400.
export const refreshTokenCredentialSchema = z.object({
  refreshToken: z.string().min(1),
});

export const setBridgeIdentityKeyBodySchema = z.object({
  identityKey: ed25519PublicKeySchema,
});

export const deviceKeyBodySchema = z.object({
  publicKey: ed25519PublicKeySchema,
});

export type DeviceKeySummary = {
  publicKey: string;
  createdAt: string;
};

export type DeviceKeysListReply = {
  deviceKeys: DeviceKeySummary[];
  /** When true, bridges refuse the unsigned handshake of apps that predate device keys. */
  legacyClientsRefused: boolean;
};

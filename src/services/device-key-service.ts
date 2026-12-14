import type { DeviceKey } from "../models/documents.js";
import type { DeviceKeySummary, DeviceKeysListReply } from "../models/key-directory.js";
import type { DeviceKeyRepository } from "../repositories/device-key-repo.js";
import type { UserRepository } from "../repositories/user-repo.js";

// Whether bridges refuse the unsigned handshake of apps that predate device
// keys, for accounts without a users.legacyClientsRefused override. A later
// release flips this to true once few such apps remain.
export const LEGACY_CLIENTS_REFUSED_DEFAULT = false;

function toSummary(deviceKey: DeviceKey): DeviceKeySummary {
  return { publicKey: deviceKey.publicKey, createdAt: deviceKey.createdAt.toISOString() };
}

// The account's directory of app-install public keys. Callers authorize every
// write with the refresh token before calling in; reads need only the userId.
export class DeviceKeyService {
  readonly #deviceKeyRepo: DeviceKeyRepository;
  readonly #userRepo: UserRepository;

  constructor(deps: { deviceKeyRepo: DeviceKeyRepository; userRepo: UserRepository }) {
    this.#deviceKeyRepo = deps.deviceKeyRepo;
    this.#userRepo = deps.userRepo;
  }

  async enroll(args: { userId: string; publicKey: string }): Promise<DeviceKeySummary> {
    return toSummary(await this.#deviceKeyRepo.enroll(args));
  }

  async delete(args: { userId: string; publicKey: string }): Promise<void> {
    await this.#deviceKeyRepo.delete(args);
  }

  async listForUser(args: { userId: string }): Promise<DeviceKeysListReply> {
    const [deviceKeys, user] = await Promise.all([
      this.#deviceKeyRepo.findByUserId(args),
      this.#userRepo.findById(args.userId),
    ]);
    // Documents are not validated on read, so only a real boolean overrides.
    const override = user?.legacyClientsRefused;
    return {
      deviceKeys: deviceKeys.map(toSummary),
      legacyClientsRefused: typeof override === "boolean" ? override : LEGACY_CLIENTS_REFUSED_DEFAULT,
    };
  }
}

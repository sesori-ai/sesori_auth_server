import { BadRequestError, NotFoundError } from "../lib/errors.js";
import type { Bridge as BridgeDoc } from "../models/documents.js";
import type { BridgePlatform, BridgeSummary } from "../models/api.js";
import { BridgeConnectionNotificationPolicy, BridgeStatus, type BridgeKind } from "../models/bridge.js";
import type { BridgeRepository } from "../repositories/bridge-repo.js";
import type { GlossaryEntryRepository } from "../repositories/glossary-entry-repo.js";
import type { BridgeStateTracker } from "./bridge-state-tracker.js";

// Upper bound on non-revoked bridges per user. Registration is idempotent
// (clients resend their bridgeId), so legitimate users stay far below this;
// the cap exists so /auth/me's bridges[] payload cannot grow unboundedly.
const MAX_ACTIVE_BRIDGES_PER_USER = 50;

// The single naming rule: a user-chosen nickname wins over the hostname the
// bridge registered with.
function displayName(bridge: { name: string; nickname?: string | null }): string {
  return bridge.nickname ?? bridge.name;
}

function toSummary(bridge: BridgeDoc): BridgeSummary {
  return {
    id: bridge.bridgeId,
    name: displayName(bridge),
    hostname: bridge.name,
    addedAt: bridge.addedAt.toISOString(),
    lastSeenAt: bridge.lastSeenAt ? bridge.lastSeenAt.toISOString() : null,
    platform: bridge.platform,
    status: bridge.status,
    kind: bridge.kind ?? null,
    identityKey: bridge.identityKey ?? null,
    // Only a record from before the key directory that never got a key.
    legacyHandshakeAllowed: !bridge.identityKey && bridge.identityKeyRequired !== true,
  };
}

export type RegisterBridgeResult = {
  bridge: BridgeSummary;
  created: boolean;
};

export class BridgeService {
  readonly #bridgeRepo: BridgeRepository;
  readonly #glossaryRepo: GlossaryEntryRepository;
  readonly #bridgeStateTracker: BridgeStateTracker;

  constructor(deps: {
    bridgeRepo: BridgeRepository;
    glossaryRepo: GlossaryEntryRepository;
    bridgeStateTracker: BridgeStateTracker;
  }) {
    this.#bridgeRepo = deps.bridgeRepo;
    this.#glossaryRepo = deps.glossaryRepo;
    this.#bridgeStateTracker = deps.bridgeStateTracker;
  }

  // Idempotent registration: a bridgeId that identifies a non-revoked bridge
  // owned by this user updates it in place. Otherwise a non-null hostKey
  // reuses this user's non-revoked bridge with the same key (a reinstall on
  // the same computer). Anything else (absent, unknown, revoked, or another
  // user's bridgeId, with no key match) silently mints a new bridge. An absent
  // or null hostKey never matches and never clears a stored key.
  async registerForUser(
    userId: string,
    input: { name: string; platform: BridgePlatform; bridgeId?: string; hostKey?: string | null; kind?: BridgeKind },
  ): Promise<RegisterBridgeResult> {
    const hostKey = input.hostKey ?? null;
    const update = { name: input.name, platform: input.platform, hostKey, kind: input.kind };
    if (input.bridgeId) {
      const updated = await this.#bridgeRepo.updateForUser(input.bridgeId, userId, update);
      if (updated) {
        return { bridge: toSummary(updated), created: false };
      }
    }

    if (hostKey) {
      const matched = await this.#bridgeRepo.updateByHostKeyForUser({ hostKey, userId, update });
      if (matched) {
        return { bridge: toSummary(matched), created: false };
      }
    }

    const existing = await this.#bridgeRepo.findByUserId(userId);
    if (existing.length >= MAX_ACTIVE_BRIDGES_PER_USER) {
      throw new BadRequestError({ debugMessage: "Too many registered bridges" });
    }

    const bridge = await this.#bridgeRepo.register({
      userId,
      name: input.name,
      platform: input.platform,
      hostKey,
      kind: input.kind,
    });

    // The pre-insert count above is racy (no DB-level constraint backs the
    // cap), so a concurrent burst can overshoot it. Re-rank after the insert
    // and self-revoke only when THIS bridge falls past the cap in
    // (addedAt, bridgeId) order. The deterministic order means contenders
    // cannot all self-revoke (the earliest one always keeps its slot), so a
    // burst admits exactly the remaining capacity once reads settle.
    // Enforcement stays best-effort under extreme interleaving — bounded by
    // the number of in-flight registrations — which is fine for a
    // payload-size cap.
    const after = await this.#bridgeRepo.findByUserId(userId);
    if (after.length > MAX_ACTIVE_BRIDGES_PER_USER) {
      const ranked = [...after].sort(
        (a, b) => a.addedAt.getTime() - b.addedAt.getTime() || (a.bridgeId < b.bridgeId ? -1 : 1),
      );
      const overflow = ranked.slice(MAX_ACTIVE_BRIDGES_PER_USER);
      if (overflow.some((b) => b.bridgeId === bridge.bridgeId)) {
        await this.#bridgeRepo.revoke(bridge.bridgeId, userId, new Date());
        throw new BadRequestError({ debugMessage: "Too many registered bridges" });
      }
    }

    return { bridge: toSummary(bridge), created: true };
  }

  async listForUser(userId: string): Promise<BridgeSummary[]> {
    const bridges = await this.#bridgeRepo.findByUserId(userId);
    return bridges.map(toSummary);
  }

  async renameForUser(args: { userId: string; bridgeId: string; nickname: string | null }): Promise<BridgeSummary> {
    const bridge = await this.#bridgeRepo.setNicknameForUser(args);
    if (!bridge) {
      throw new NotFoundError({ debugMessage: "Bridge not found or revoked" });
    }
    return toSummary(bridge);
  }

  async setIdentityKeyForUser(args: { userId: string; bridgeId: string; identityKey: string }): Promise<BridgeSummary> {
    const bridge = await this.#bridgeRepo.setIdentityKeyForUser(args);
    if (!bridge) {
      throw new NotFoundError({ debugMessage: "Bridge not found or revoked" });
    }
    return toSummary(bridge);
  }

  async revokeForUser(userId: string, bridgeId: string): Promise<boolean> {
    const revoked = await this.#bridgeRepo.revoke(bridgeId, userId, new Date());
    if (revoked) {
      // Revocation owns timer cancellation; glossary cleanup failure must not
      // leave a notification queued for a bridge that is already inactive.
      this.#bridgeStateTracker.cancelPendingForBridge(userId, bridgeId);
    }

    // Always clean after the revocation attempt. Successful revocation closes
    // the active-bridge admission gate before deletion; a retry after a failed
    // cleanup still removes stale rows even though revoke now returns false.
    await this.#glossaryRepo.deleteByUserAndBridge({ userId, bridgeId });
    return revoked;
  }

  async revokeAllForUser(userId: string): Promise<void> {
    const bridges = await this.#bridgeRepo.revokeAllForUser(userId, new Date());
    for (const bridge of bridges) {
      // Cancel every timer before persistence cleanup so a cleanup failure
      // cannot emit a notification for an already-revoked bridge.
      this.#bridgeStateTracker.cancelPendingForBridge(userId, bridge.bridgeId);
    }

    // Candidate IDs come from bounded glossary storage, not unbounded bridge
    // history. Rechecking revocation protects a bridge registered concurrently,
    // while including older revoked candidates makes failed cleanup retryable.
    const candidateIds = await this.#glossaryRepo.findBridgeLocalOwnerIdsByUser({ userId });
    const revokedIds = await this.#bridgeRepo.findRevokedIdsForUser({ userId, bridgeIds: candidateIds });
    await this.#glossaryRepo.deleteByUserAndBridges({ userId, bridgeIds: revokedIds });
  }

  // Atomically records a relay-reported status event. found=false means the
  // bridge is unknown, revoked, or another user's — the route turns that into
  // the 404 the relay converts to WS close 4006. A stale (out-of-order) event
  // on a live bridge reports found=true and is dropped silently: surfacing it
  // as 404 would make the relay close a live bridge over event reordering.
  async recordStatusReport(args: {
    bridgeId: string;
    userId: string;
    status: BridgeStatus;
    at: Date;
    notificationPolicy: BridgeConnectionNotificationPolicy;
    connectionId: string | null;
    policyOnly: boolean;
  }): Promise<{ found: boolean }> {
    const result = await this.#bridgeRepo.recordStatusChange(args.bridgeId, args.userId, args.status, args.at);
    if (!result.found || !result.updated) {
      return { found: result.found };
    }

    if (result.statusChanged || args.policyOnly) {
      this.#bridgeStateTracker.handleStatusChangeForBridge({
        userId: args.userId,
        bridgeId: args.bridgeId,
        status: args.status,
        notificationPolicy: args.notificationPolicy,
        connectionId: args.connectionId,
        bridgeName: displayName(result),
      });
    }
    return { found: true };
  }

  async recordConnectionObservation(args: {
    bridgeId: string;
    userId: string;
    connectionId: string;
    deviceId: string;
  }): Promise<{ found: boolean }> {
    const bridge = await this.#bridgeRepo.findByIdForUser(args.bridgeId, args.userId);
    if (!bridge) {
      return { found: false };
    }
    this.#bridgeStateTracker.markConnectionObserved(args);
    return { found: true };
  }
}

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BridgeConnectionNotificationPolicy, BridgeStatus } from "../../src/models/bridge.js";
import type { BridgeRepository } from "../../src/repositories/bridge-repo.js";
import { BridgeService } from "../../src/services/bridge-service.js";
import type { BridgeStateTracker } from "../../src/services/bridge-state-tracker.js";
import { RelayConnectionService } from "../../src/services/relay-connection-service.js";
import { FakeRelay } from "../helpers/fake-relay.js";

function createService(args: { bridgeRepo: object; bridgeStateTracker: object }): BridgeService {
  return new BridgeService({
    bridgeRepo: args.bridgeRepo as unknown as BridgeRepository,
    bridgeStateTracker: args.bridgeStateTracker as unknown as BridgeStateTracker,
    relayConnectionService: new RelayConnectionService({ relay: new FakeRelay(), onCallFailed: () => undefined }),
  });
}

describe("BridgeService revocation", () => {
  it("cancels an individually revoked bridge timer", async () => {
    const cancelled: string[] = [];
    const service = createService({
      bridgeRepo: { revoke: async () => true },
      bridgeStateTracker: {
        cancelPendingForBridge: (_userId: string, bridgeId: string) => cancelled.push(bridgeId),
      },
    });

    assert.equal(await service.revokeForUser("user", "br_bridge0001"), true);
    assert.deepEqual(cancelled, ["br_bridge0001"]);
  });

  it("cancels the timer of every bridge revoked at once", async () => {
    const cancelled: string[] = [];
    const service = createService({
      bridgeRepo: {
        revokeAllForUser: async () => [{ bridgeId: "br_bridge0001" }, { bridgeId: "br_bridge0002" }],
      },
      bridgeStateTracker: {
        cancelPendingForBridge: (_userId: string, bridgeId: string) => cancelled.push(bridgeId),
      },
    });

    await service.revokeAllForUser("user");

    assert.deepEqual(cancelled, ["br_bridge0001", "br_bridge0002"]);
  });
});

describe("BridgeService connection observation", () => {
  it("validates ownership without mutating persisted bridge status", async () => {
    const events: string[] = [];
    const service = createService({
      bridgeRepo: {
        findByIdForUser: async () => {
          events.push("validate");
          return { bridgeId: "br_bridge0001" };
        },
        recordStatusChange: async () => {
          events.push("status");
          throw new Error("must not mutate status");
        },
      },
      bridgeStateTracker: {
        markConnectionObserved: () => events.push("observe"),
      },
    });

    const result = await service.recordConnectionObservation({
      userId: "user",
      bridgeId: "br_bridge0001",
      connectionId: "0123456789abcdef0123456789abcdef",
      deviceId: "123e4567-e89b-42d3-a456-426614174000",
    });

    assert.deepEqual(result, { found: true });
    assert.deepEqual(events, ["validate", "observe"]);
  });
});

describe("BridgeService status reports", () => {
  it("passes the nickname as the bridge name to the tracker for a status change", async () => {
    const tracked: unknown[] = [];
    const service = createService({
      bridgeRepo: {
        recordStatusChange: async () => ({
          found: true,
          updated: true,
          statusChanged: true,
          name: "dev-laptop",
          nickname: "Work Mac",
        }),
      },
      bridgeStateTracker: {
        handleStatusChangeForBridge: (args: unknown) => tracked.push(args),
      },
    });

    const result = await service.recordStatusReport({
      userId: "user",
      bridgeId: "br_bridge0001",
      status: BridgeStatus.inactive,
      at: new Date("2026-10-14T10:00:00Z"),
      notificationPolicy: BridgeConnectionNotificationPolicy.Conservative,
      connectionId: null,
      policyOnly: false,
    });

    assert.deepEqual(result, { found: true });
    assert.deepEqual(tracked, [
      {
        userId: "user",
        bridgeId: "br_bridge0001",
        status: BridgeStatus.inactive,
        notificationPolicy: BridgeConnectionNotificationPolicy.Conservative,
        connectionId: null,
        bridgeName: "Work Mac",
      },
    ]);
  });
});

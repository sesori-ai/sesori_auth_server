import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ObjectId } from "mongodb";
import type { SettingsConfiguration } from "../../src/models/documents.js";
import { AuthDbCollection, MongoDbDatabase } from "../../src/types/mongo.js";
import { createTestApp, type TestContext } from "../helpers/setup.js";

type NotificationsBody = {
  aiInteraction: boolean;
  connectionStatus: boolean;
  systemUpdate: boolean;
  agentRequested: boolean;
  agentUrgent: boolean;
  inboxThreshold: string;
  sessionMessage: boolean;
};

type SettingsBody = {
  deviceId: string;
  notifications: NotificationsBody;
  updatedAt: string | null;
};

const ALL_ENABLED: NotificationsBody = {
  aiInteraction: true,
  connectionStatus: true,
  systemUpdate: true,
  agentRequested: true,
  agentUrgent: true,
  inboxThreshold: "high",
  sessionMessage: false,
};

// The notification keys the released v1.16.0 app reads, each as a required bool.
const RELEASED_APP_BOOLEAN_KEYS = ["aiInteraction", "sessionMessage", "connectionStatus", "systemUpdate"] as const;

function assertReadableByReleasedApp(notifications: NotificationsBody) {
  for (const key of RELEASED_APP_BOOLEAN_KEYS) {
    assert.equal(typeof notifications[key], "boolean", key);
  }
  assert.equal(notifications.sessionMessage, false);
}

// Seed documents whose notifications may carry keys outside the current registry
// (a toggle that was later removed), so evolution behaviour can be exercised.
type SeedableSettings = Omit<SettingsConfiguration, "notifications"> & {
  notifications: Record<string, boolean | string>;
};

describe("/auth/settings routes", () => {
  let ctx: TestContext;

  before(async () => {
    ctx = await createTestApp();
  });

  after(async () => {
    await ctx.cleanup();
  });

  function getSettings(accessToken: string | null, deviceId: string) {
    return ctx.app.inject({
      method: "GET",
      url: `/auth/settings/${encodeURIComponent(deviceId)}`,
      headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {},
    });
  }

  function patchSettings(accessToken: string | null, deviceId: string, body: unknown) {
    return ctx.app.inject({
      method: "PATCH",
      url: `/auth/settings/${encodeURIComponent(deviceId)}`,
      headers: {
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        "content-type": "application/json",
      },
      payload: JSON.stringify(body),
    });
  }

  function deleteAllSettings(accessToken: string | null) {
    return ctx.app.inject({
      method: "DELETE",
      url: "/auth/settings",
      headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {},
    });
  }

  it("GET returns all-enabled defaults for a device with no stored settings", async () => {
    const user = await ctx.createUser();
    const deviceId = randomUUID();

    const res = await getSettings(user.accessToken, deviceId);

    assert.equal(res.statusCode, 200);
    const body = res.json<SettingsBody>();
    assert.equal(body.deviceId, deviceId);
    assert.deepEqual(body.notifications, ALL_ENABLED);
    assert.equal(body.updatedAt, null);
  });

  it("PATCH changes a single toggle and returns the fully-resolved settings", async () => {
    const user = await ctx.createUser();
    const deviceId = randomUUID();

    const res = await patchSettings(user.accessToken, deviceId, { notifications: { aiInteraction: false } });

    assert.equal(res.statusCode, 200);
    const body = res.json<SettingsBody>();
    assert.deepEqual(body.notifications, { ...ALL_ENABLED, aiInteraction: false });
    assert.equal(typeof body.updatedAt, "string");
  });

  it("PATCH persists and merges without clobbering other toggles", async () => {
    const user = await ctx.createUser();
    const deviceId = randomUUID();

    await patchSettings(user.accessToken, deviceId, { notifications: { aiInteraction: false } });
    await patchSettings(user.accessToken, deviceId, { notifications: { inboxThreshold: "urgent" } });

    const res = await getSettings(user.accessToken, deviceId);
    const body = res.json<SettingsBody>();
    assert.deepEqual(body.notifications, { ...ALL_ENABLED, aiInteraction: false, inboxThreshold: "urgent" });
  });

  it("PATCH stores every inbox threshold and the agent toggles", async () => {
    const user = await ctx.createUser();
    const deviceId = randomUUID();

    for (const inboxThreshold of ["off", "urgent", "high", "normal", "all"]) {
      const res = await patchSettings(user.accessToken, deviceId, { notifications: { inboxThreshold } });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json<SettingsBody>().notifications.inboxThreshold, inboxThreshold);
    }

    const res = await patchSettings(user.accessToken, deviceId, {
      notifications: { agentRequested: false, agentUrgent: false },
    });
    assert.deepEqual(res.json<SettingsBody>().notifications, {
      ...ALL_ENABLED,
      agentRequested: false,
      agentUrgent: false,
      inboxThreshold: "all",
    });
  });

  it("PATCH rejects an unknown inbox threshold and a non-boolean agent toggle", async () => {
    const user = await ctx.createUser();
    const deviceId = randomUUID();

    for (const notifications of [{ inboxThreshold: "sometimes" }, { inboxThreshold: true }, { agentUrgent: "no" }]) {
      const res = await patchSettings(user.accessToken, deviceId, { notifications });
      assert.equal(res.statusCode, 400, JSON.stringify(notifications));
    }
  });

  it("GET and PATCH responses keep the shape the released v1.16.0 app reads", async () => {
    const user = await ctx.createUser();
    const deviceId = randomUUID();

    const fresh = await getSettings(user.accessToken, deviceId);
    assertReadableByReleasedApp(fresh.json<SettingsBody>().notifications);

    const patched = await patchSettings(user.accessToken, deviceId, { notifications: { sessionMessage: true } });
    assert.equal(patched.statusCode, 200);
    assertReadableByReleasedApp(patched.json<SettingsBody>().notifications);

    const stored = await getSettings(user.accessToken, deviceId);
    assertReadableByReleasedApp(stored.json<SettingsBody>().notifications);
  });

  it("PATCH accepts the retired sessionMessage toggle from older apps and ignores it", async () => {
    const user = await ctx.createUser();
    const deviceId = randomUUID();

    const onlyRetired = await patchSettings(user.accessToken, deviceId, { notifications: { sessionMessage: false } });
    assert.equal(onlyRetired.statusCode, 200);
    assert.deepEqual(onlyRetired.json<SettingsBody>().notifications, ALL_ENABLED);

    const mixed = await patchSettings(user.accessToken, deviceId, {
      notifications: { sessionMessage: true, aiInteraction: false },
    });
    assert.equal(mixed.statusCode, 200);
    assert.deepEqual(mixed.json<SettingsBody>().notifications, { ...ALL_ENABLED, aiInteraction: false });

    const stored = await ctx.dbAccessor
      .getCollection<SeedableSettings>(MongoDbDatabase.Auth, AuthDbCollection.SettingsConfiguration)
      .findOne({ userId: new ObjectId(user.userId), deviceId });
    assert.ok(stored && !("sessionMessage" in stored.notifications), "the retired toggle is never stored");
  });

  it("rejects payloads that change nothing or carry unknown fields", async () => {
    const user = await ctx.createUser();
    const deviceId = randomUUID();

    const empty = await patchSettings(user.accessToken, deviceId, {});
    const emptyGroup = await patchSettings(user.accessToken, deviceId, { notifications: {} });
    const unknownGroup = await patchSettings(user.accessToken, deviceId, { foo: true });
    const unknownToggle = await patchSettings(user.accessToken, deviceId, { notifications: { bogus: true } });
    const nonBoolean = await patchSettings(user.accessToken, deviceId, { notifications: { aiInteraction: "yes" } });

    assert.equal(empty.statusCode, 400);
    assert.equal(emptyGroup.statusCode, 400);
    assert.equal(unknownGroup.statusCode, 400);
    assert.equal(unknownToggle.statusCode, 400);
    assert.equal(nonBoolean.statusCode, 400);
  });

  it("requires a Bearer token on every route", async () => {
    const deviceId = randomUUID();

    const get = await getSettings(null, deviceId);
    const patch = await patchSettings(null, deviceId, { notifications: { aiInteraction: false } });
    const removed = await deleteAllSettings(null);

    assert.equal(get.statusCode, 401);
    assert.equal(patch.statusCode, 401);
    assert.equal(removed.statusCode, 401);
  });

  it("rejects a deviceId that is not a UUIDv4", async () => {
    const user = await ctx.createUser();

    const get = await getSettings(user.accessToken, "not-a-uuid");
    const patch = await patchSettings(user.accessToken, "not-a-uuid", { notifications: { aiInteraction: false } });

    assert.equal(get.statusCode, 400);
    assert.equal(patch.statusCode, 400);
  });

  it("treats the deviceId case-insensitively", async () => {
    const user = await ctx.createUser();
    const deviceId = randomUUID();

    const upper = await patchSettings(user.accessToken, deviceId.toUpperCase(), {
      notifications: { connectionStatus: false },
    });
    assert.equal(upper.statusCode, 200);
    assert.equal(upper.json<SettingsBody>().deviceId, deviceId);

    const res = await getSettings(user.accessToken, deviceId);
    assert.equal(res.json<SettingsBody>().notifications.connectionStatus, false);
  });

  it("scopes settings to the caller — a device is isolated per user (no IDOR)", async () => {
    const userA = await ctx.createUser();
    const userB = await ctx.createUser();
    const deviceId = randomUUID();

    await patchSettings(userA.accessToken, deviceId, { notifications: { aiInteraction: false } });

    const bReadsSharedDeviceId = await getSettings(userB.accessToken, deviceId);
    assert.deepEqual(bReadsSharedDeviceId.json<SettingsBody>().notifications, ALL_ENABLED);

    await patchSettings(userB.accessToken, deviceId, { notifications: { systemUpdate: false } });

    const aStillOwnsItsDoc = await getSettings(userA.accessToken, deviceId);
    assert.deepEqual(aStillOwnsItsDoc.json<SettingsBody>().notifications, { ...ALL_ENABLED, aiInteraction: false });

    const bOwnsSeparateDoc = await getSettings(userB.accessToken, deviceId);
    assert.deepEqual(bOwnsSeparateDoc.json<SettingsBody>().notifications, { ...ALL_ENABLED, systemUpdate: false });
  });

  it("resolves defaults for toggles missing from a legacy record and ignores retired ones", async () => {
    const user = await ctx.createUser();
    const deviceId = randomUUID();
    const now = new Date();
    await ctx.dbAccessor
      .getCollection<SeedableSettings>(MongoDbDatabase.Auth, AuthDbCollection.SettingsConfiguration)
      .insertOne({
        _id: new ObjectId(),
        userId: new ObjectId(user.userId),
        deviceId,
        notifications: { aiInteraction: false, sessionMessage: false, retiredToggle: true, inboxThreshold: "bogus" },
        createdAt: now,
        updatedAt: now,
      });

    const res = await getSettings(user.accessToken, deviceId);
    const body = res.json<SettingsBody>();
    assert.deepEqual(body.notifications, { ...ALL_ENABLED, aiInteraction: false });
    assert.ok(!("retiredToggle" in body.notifications));
    assert.equal(body.notifications.sessionMessage, false);
  });

  it("DELETE clears every device the account configured, not just one", async () => {
    const user = await ctx.createUser();
    const firstDevice = randomUUID();
    const secondDevice = randomUUID();

    await patchSettings(user.accessToken, firstDevice, {
      notifications: { aiInteraction: false, systemUpdate: false },
    });
    await patchSettings(user.accessToken, secondDevice, { notifications: { agentUrgent: false } });

    const removed = await deleteAllSettings(user.accessToken);
    assert.equal(removed.statusCode, 200);
    assert.deepEqual(removed.json(), { ok: true });

    // A null updatedAt is only reachable when no document exists, so this
    // distinguishes deleted records from ones reset to all-true values.
    for (const deviceId of [firstDevice, secondDevice]) {
      const body = (await getSettings(user.accessToken, deviceId)).json<SettingsBody>();
      assert.deepEqual(body.notifications, ALL_ENABLED);
      assert.equal(body.updatedAt, null);
    }
  });

  it("DELETE is idempotent for an account that stored nothing", async () => {
    const user = await ctx.createUser();
    const deviceId = randomUUID();

    const first = await deleteAllSettings(user.accessToken);
    const second = await deleteAllSettings(user.accessToken);

    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);

    const res = await getSettings(user.accessToken, deviceId);
    assert.deepEqual(res.json<SettingsBody>().notifications, ALL_ENABLED);
  });

  // The account is taken from the verified token, so one account deleting its
  // settings must never reach another's, including on a shared deviceId.
  it("scopes DELETE to the calling account and leaves other accounts intact", async () => {
    const userA = await ctx.createUser();
    const userB = await ctx.createUser();
    const sharedDeviceId = randomUUID();

    await patchSettings(userA.accessToken, sharedDeviceId, { notifications: { aiInteraction: false } });
    await patchSettings(userA.accessToken, randomUUID(), { notifications: { systemUpdate: false } });
    await patchSettings(userB.accessToken, sharedDeviceId, { notifications: { systemUpdate: false } });

    const removed = await deleteAllSettings(userB.accessToken);
    assert.equal(removed.statusCode, 200);

    const aStillOwnsItsDoc = await getSettings(userA.accessToken, sharedDeviceId);
    assert.deepEqual(aStillOwnsItsDoc.json<SettingsBody>().notifications, { ...ALL_ENABLED, aiInteraction: false });

    const bWasCleared = await getSettings(userB.accessToken, sharedDeviceId);
    assert.deepEqual(bWasCleared.json<SettingsBody>().notifications, ALL_ENABLED);
  });
});

import { inspect } from "node:util";
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { DevicePlatform, DeviceTokenKind, NotificationPermission } from "../../src/models/device.js";
import { NotificationSendOutcome } from "../../src/models/notification.js";
import { ActivationStateRepository } from "../../src/repositories/activation-state-repo.js";
import { DeviceTokenRepository } from "../../src/repositories/device-token-repo.js";
import { ActivationService } from "../../src/services/activation-service.js";
import type { BridgeStateTracker } from "../../src/services/bridge-state-tracker.js";
import type { NotificationService } from "../../src/services/notification-service.js";
import { createTestApp, type TestContext } from "../helpers/setup.js";

type SendCall = {
  userId: string;
  payload: unknown;
};

type TrackerCall = {
  userId: string;
  bridgeId: string;
  bridgeName: string;
  status: string;
};

function hasProjectId(payload: unknown): payload is { data: { projectId: string } } {
  if (typeof payload !== "object" || payload === null || !("data" in payload)) {
    return false;
  }
  const data = payload.data;
  return typeof data === "object" && data !== null && "projectId" in data && typeof data.projectId === "string";
}

function hasAgentId(payload: unknown, agentId: string): boolean {
  if (typeof payload !== "object" || payload === null || !("data" in payload)) {
    return false;
  }
  const data = payload.data;
  return typeof data === "object" && data !== null && "agentId" in data && data.agentId === agentId;
}

describe("Notification routes", () => {
  let ctx: TestContext;
  let deviceTokenRepo: DeviceTokenRepository;
  let activationStateRepo: ActivationStateRepository;
  const sendCalls: SendCall[] = [];
  const dismissCalls: unknown[] = [];
  const trackerCalls: TrackerCall[] = [];

  const notificationServiceMock = {
    sendToUser: async (userId: string, payload: unknown) => {
      sendCalls.push({ userId, payload });
      return { devicesNotified: 2, retryableFailures: 0, outcome: NotificationSendOutcome.Sent };
    },
    dismissForUser: async (args: unknown) => {
      dismissCalls.push(args);
    },
  } as unknown as NotificationService;

  const bridgeStateTrackerMock = {
    handleStatusChangeForBridge: (args: TrackerCall) => {
      trackerCalls.push(args);
    },
    cancelPendingForBridge: () => {},
    dispose: () => {},
  } as unknown as BridgeStateTracker;

  before(async () => {
    ctx = await createTestApp({
      notificationService: notificationServiceMock,
      bridgeStateTracker: bridgeStateTrackerMock,
    });
    deviceTokenRepo = new DeviceTokenRepository(ctx.dbAccessor);
    activationStateRepo = new ActivationStateRepository(ctx.dbAccessor);
  });

  beforeEach(() => {
    sendCalls.length = 0;
    dismissCalls.length = 0;
    trackerCalls.length = 0;
  });

  afterEach(() => {
    mock.restoreAll();
  });

  after(async () => {
    await ctx.cleanup();
  });

  it("POST /notifications/register-token accepts and persists every supported platform", async () => {
    const user = await ctx.createUser();
    const desktopPlatforms = ["macos", "windows", "linux"] as const;
    const mobilePlatforms = ["ios", "android"] as const;
    const register = async (platform: (typeof desktopPlatforms)[number] | (typeof mobilePlatforms)[number]) => {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/notifications/register-token",
        headers: {
          authorization: `Bearer ${user.accessToken}`,
          "content-type": "application/json",
        },
        payload: JSON.stringify({ token: `fcm-token-${platform}`, platform }),
      });

      assert.equal(res.statusCode, 200, platform);
      assert.deepEqual(res.json(), { ok: true }, platform);
    };

    for (const platform of desktopPlatforms) {
      await register(platform);
    }
    const firstAppToken = (await deviceTokenRepo.findByUserId(user.userId)).find(
      (token) => token.token === "fcm-token-macos",
    );
    const desktopActivationState = await activationStateRepo.findByUserId(user.userId);
    assert.ok(firstAppToken);
    assert.equal(desktopActivationState?.mobileSetupAt?.toISOString(), firstAppToken.createdAt.toISOString());

    for (const platform of mobilePlatforms) {
      await register(platform);
    }

    const supportedPlatforms = [...desktopPlatforms, ...mobilePlatforms];
    const tokens = await deviceTokenRepo.findByUserId(user.userId);
    assert.equal(tokens.length, supportedPlatforms.length);
    const platformsByToken = new Map(tokens.map((token) => [token.token, token.platform]));
    for (const platform of supportedPlatforms) {
      assert.equal(platformsByToken.get(`fcm-token-${platform}`), platform);
    }

    const activationState = await activationStateRepo.findByUserId(user.userId);
    assert.ok(activationState?.mobileSetupAt);
    assert.equal(activationState.mobileSetupAt.toISOString(), firstAppToken.createdAt.toISOString());
    assert.equal(activationState.bridgeReminderBaseAt?.toISOString(), firstAppToken.createdAt.toISOString());
  });

  it("POST /notifications/register-token preserves first app activation when a token changes platform", async () => {
    const user = await ctx.createUser();
    const token = `fcm-transition-${user.userId}`;
    const register = (platform: "macos" | "ios") =>
      ctx.app.inject({
        method: "POST",
        url: "/notifications/register-token",
        headers: {
          authorization: `Bearer ${user.accessToken}`,
          "content-type": "application/json",
        },
        payload: JSON.stringify({ token, platform }),
      });

    const desktopResponse = await register("macos");
    assert.equal(desktopResponse.statusCode, 200);
    const desktopToken = (await deviceTokenRepo.findByUserId(user.userId))[0];
    const desktopActivationState = await activationStateRepo.findByUserId(user.userId);
    assert.ok(desktopToken);
    assert.equal(desktopActivationState?.mobileSetupAt?.toISOString(), desktopToken.createdAt.toISOString());
    await new Promise((resolve) => setTimeout(resolve, 10));

    const mobileResponse = await register("ios");
    assert.equal(mobileResponse.statusCode, 200);
    const mobileToken = (await deviceTokenRepo.findByUserId(user.userId))[0];
    const activationState = await activationStateRepo.findByUserId(user.userId);

    assert.ok(mobileToken);
    assert.equal(mobileToken.platform, "ios");
    assert.equal(mobileToken.createdAt.toISOString(), desktopToken.createdAt.toISOString());
    assert.ok(mobileToken.updatedAt.getTime() > desktopToken.updatedAt.getTime());
    assert.equal(activationState?.mobileSetupAt?.toISOString(), desktopToken.createdAt.toISOString());
    assert.equal(activationState?.bridgeReminderBaseAt?.toISOString(), desktopToken.createdAt.toISOString());
  });

  it("POST /notifications/register-token succeeds when activation recording fails", async () => {
    const user = await ctx.createUser();
    const recordMock = mock.method(ActivationService.prototype, "recordAppSetup", async () => {
      throw new Error("activation unavailable");
    });
    const warnMock = mock.method(console, "warn", () => {});

    const res = await ctx.app.inject({
      method: "POST",
      url: "/notifications/register-token",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ token: "fcm-token-soft-fail", platform: "android" }),
    });

    assert.equal(res.statusCode, 200);
    assert.equal(recordMock.mock.callCount(), 1);
    assert.equal(warnMock.mock.callCount(), 1);
    assert.doesNotMatch(inspect(warnMock.mock.calls[0]?.arguments), /activation unavailable/);
    assert.equal((await deviceTokenRepo.findByUserId(user.userId)).length, 1);
  });

  it("POST /notifications/register-token returns 401 without auth", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/notifications/register-token",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ token: "fcm-token-2", platform: "android" }),
    });

    assert.equal(res.statusCode, 401);
  });

  it("POST /notifications/register-token returns 400 with invalid platform", async () => {
    const user = await ctx.createUser();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/notifications/register-token",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ token: "fcm-token-3", platform: "web" }),
    });

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: "bad_request" });
  });

  it("DELETE /notifications/tokens/:token returns 200 with auth", async () => {
    const user = await ctx.createUser();
    const token = "token/with:special?chars";
    await deviceTokenRepo.upsertToken({
      userId: user.userId,
      token,
      kind: DeviceTokenKind.RegistrationToken,
      platform: DevicePlatform.android,
    });
    const registerMock = mock.method(ctx.appClientPresenceService, "registerToken", async () => {
      throw new Error("deletion must not delegate through presence service");
    });

    const res = await ctx.app.inject({
      method: "DELETE",
      url: `/notifications/tokens/${encodeURIComponent(token)}`,
      headers: {
        authorization: `Bearer ${user.accessToken}`,
      },
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ok: true });
    assert.equal(registerMock.mock.callCount(), 0);
    const tokens = await deviceTokenRepo.findByUserId(user.userId);
    assert.equal(tokens.length, 0);
  });

  describe("Firebase Installation IDs", () => {
    const deviceA = "550e8400-e29b-41d4-a716-446655440000";
    const deviceB = "6fa459ea-ee8a-4ca4-894e-db77e160355e";

    const register = (accessToken: string, body: Record<string, string>) =>
      ctx.app.inject({
        method: "POST",
        url: "/notifications/register-token",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        payload: JSON.stringify(body),
      });

    const storedKinds = async (userId: string) =>
      new Map((await deviceTokenRepo.findByUserId(userId)).map((row) => [row.token, row.kind]));

    it("POST /notifications/register-token stores a fid with its kind", async () => {
      const user = await ctx.createUser();

      const res = await register(user.accessToken, { fid: "fid-new", platform: "ios", deviceId: deviceA });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { ok: true });
      const rows = await deviceTokenRepo.findByUserId(user.userId);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.token, "fid-new");
      assert.equal(rows[0]?.kind, DeviceTokenKind.InstallationId);
      assert.equal(rows[0]?.platform, DevicePlatform.ios);
      assert.equal(rows[0]?.deviceId, deviceA);
      assert.ok((await activationStateRepo.findByUserId(user.userId))?.mobileSetupAt);
    });

    it("POST /notifications/register-token stores the reported notification permission", async () => {
      const user = await ctx.createUser();

      await register(user.accessToken, {
        fid: "fid-denied",
        platform: "ios",
        deviceId: deviceA,
        notificationPermission: "denied",
      });
      await register(user.accessToken, { token: "token-silent", platform: "android" });

      const permissions = new Map(
        (await deviceTokenRepo.findByUserId(user.userId)).map((row) => [row.token, row.notificationPermission]),
      );
      assert.deepEqual(
        permissions,
        new Map([
          ["fid-denied", NotificationPermission.Denied],
          ["token-silent", NotificationPermission.Unknown],
        ]),
      );

      const invalid = await register(user.accessToken, {
        fid: "fid-x",
        platform: "ios",
        deviceId: deviceA,
        notificationPermission: "provisional",
      });
      assert.equal(invalid.statusCode, 400);
    });

    it("POST /notifications/register-token still stores a token with kind token", async () => {
      const user = await ctx.createUser();

      const res = await register(user.accessToken, { token: "fcm-token-kind", platform: "android" });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(
        await storedKinds(user.userId),
        new Map([["fcm-token-kind", DeviceTokenKind.RegistrationToken]]),
      );
    });

    it("POST /notifications/register-token requires exactly one of token or fid", async () => {
      const user = await ctx.createUser();

      for (const body of [
        { token: "fcm-token-both", fid: "fid-both", platform: "ios" },
        { platform: "ios" },
        { fid: "", platform: "ios" },
      ]) {
        const res = await register(user.accessToken, body);
        assert.equal(res.statusCode, 400, JSON.stringify(body));
        assert.deepEqual(res.json(), { error: "bad_request" });
      }
      assert.equal((await deviceTokenRepo.findByUserId(user.userId)).length, 0);
    });

    it("a fid replaces this user's token rows for the same deviceId and those without one", async () => {
      const user = await ctx.createUser();
      const otherUser = await ctx.createUser();
      await register(user.accessToken, { token: "token-device-a", platform: "ios", deviceId: deviceA });
      await register(user.accessToken, { token: "token-device-b", platform: "ios", deviceId: deviceB });
      await register(user.accessToken, { token: "token-no-device", platform: "ios" });
      await register(user.accessToken, { fid: "fid-device-a-old", platform: "ios", deviceId: deviceA });
      await register(user.accessToken, { fid: "fid-no-device", platform: "ios" });
      await register(otherUser.accessToken, { token: "other-token-device-a", platform: "ios", deviceId: deviceA });
      await register(otherUser.accessToken, { token: "other-token-no-device", platform: "ios" });

      const res = await register(user.accessToken, { fid: "fid-device-a", platform: "ios", deviceId: deviceA });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(
        await storedKinds(user.userId),
        new Map([
          ["token-device-b", DeviceTokenKind.RegistrationToken],
          ["fid-device-a-old", DeviceTokenKind.InstallationId],
          ["fid-no-device", DeviceTokenKind.InstallationId],
          ["fid-device-a", DeviceTokenKind.InstallationId],
        ]),
      );
      assert.deepEqual(
        await storedKinds(otherUser.userId),
        new Map([
          ["other-token-device-a", DeviceTokenKind.RegistrationToken],
          ["other-token-no-device", DeviceTokenKind.RegistrationToken],
        ]),
      );
    });

    it("a fid without a deviceId leaves every token row alone", async () => {
      const user = await ctx.createUser();
      await register(user.accessToken, { token: "token-kept-a", platform: "ios", deviceId: deviceA });
      await register(user.accessToken, { token: "token-kept-none", platform: "ios" });

      const res = await register(user.accessToken, { fid: "fid-no-device", platform: "ios" });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(
        await storedKinds(user.userId),
        new Map([
          ["token-kept-a", DeviceTokenKind.RegistrationToken],
          ["token-kept-none", DeviceTokenKind.RegistrationToken],
          ["fid-no-device", DeviceTokenKind.InstallationId],
        ]),
      );
    });

    it("a token registration leaves the same device's fid alone", async () => {
      const user = await ctx.createUser();
      await register(user.accessToken, { fid: "fid-kept", platform: "ios", deviceId: deviceA });

      const res = await register(user.accessToken, { token: "token-after-fid", platform: "ios", deviceId: deviceA });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(
        await storedKinds(user.userId),
        new Map([
          ["fid-kept", DeviceTokenKind.InstallationId],
          ["token-after-fid", DeviceTokenKind.RegistrationToken],
        ]),
      );
    });

    it("DELETE /notifications/fids/:fid removes only the caller's fid", async () => {
      const user = await ctx.createUser();
      const otherUser = await ctx.createUser();
      await register(user.accessToken, { fid: "fid-to-delete", platform: "ios", deviceId: deviceA });
      await register(user.accessToken, { token: "token-not-a-fid", platform: "ios" });
      await register(otherUser.accessToken, { fid: "fid-other-user", platform: "ios" });

      const remove = (accessToken: string | null, value: string) =>
        ctx.app.inject({
          method: "DELETE",
          url: `/notifications/fids/${encodeURIComponent(value)}`,
          headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {},
        });

      assert.equal((await remove(null, "fid-to-delete")).statusCode, 401);
      for (const value of ["fid-to-delete", "token-not-a-fid", "fid-other-user", "fid-unknown"]) {
        const res = await remove(user.accessToken, value);
        assert.equal(res.statusCode, 200, value);
        assert.deepEqual(res.json(), { ok: true }, value);
      }

      assert.deepEqual(
        await storedKinds(user.userId),
        new Map([["token-not-a-fid", DeviceTokenKind.RegistrationToken]]),
      );
      assert.deepEqual(
        await storedKinds(otherUser.userId),
        new Map([["fid-other-user", DeviceTokenKind.InstallationId]]),
      );
    });
  });

  it("POST /notifications/send returns 200 and calls notificationService.sendToUser", async () => {
    const user = await ctx.createUser();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/notifications/send",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        category: "ai_interaction",
        title: "Need your input",
        body: "The assistant is waiting for confirmation.",
        collapseKey: "ai_interaction",
        data: {
          category: "ai_interaction",
          eventType: "question_asked",
          sessionId: "abc123",
          projectId: "/Users/alexandrudochioiu/sesori-ai/sesori_apps_monorepo",
          bridgeId: "br_bridge0001",
        },
      }),
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ok: true, devicesNotified: 2, outcome: "sent" });
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0]?.userId, user.userId);
    assert.ok(hasProjectId(sendCalls[0]?.payload));
    assert.equal(sendCalls[0].payload.data.projectId, "/Users/alexandrudochioiu/sesori-ai/sesori_apps_monorepo");
    assert.deepEqual(sendCalls[0].payload.data, {
      category: "ai_interaction",
      eventType: "question_asked",
      sessionId: "abc123",
      projectId: "/Users/alexandrudochioiu/sesori-ai/sesori_apps_monorepo",
      bridgeId: "br_bridge0001",
    });
  });

  it("POST /notifications/send keeps data.taskId", async () => {
    const user = await ctx.createUser();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/notifications/send",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        category: "session_message",
        title: "Scheduled task can't start",
        body: "The project folder is missing.",
        collapseKey: null,
        data: {
          category: "session_message",
          eventType: "scheduled_task_run_failed",
          bridgeId: "br_bridge0001",
          taskId: "task-123",
        },
      }),
    });

    assert.equal(res.statusCode, 200);
    assert.equal(sendCalls.length, 1);
    assert.deepEqual(sendCalls[0]?.payload.data, {
      category: "session_message",
      eventType: "scheduled_task_run_failed",
      bridgeId: "br_bridge0001",
      taskId: "task-123",
    });
  });

  it("POST /notifications/send returns 400 with a malformed data.bridgeId", async () => {
    const user = await ctx.createUser();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/notifications/send",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        category: "ai_interaction",
        title: "Need your input",
        body: "The assistant is waiting for confirmation.",
        collapseKey: null,
        data: { category: "ai_interaction", bridgeId: "not-a-bridge" },
      }),
    });

    assert.equal(res.statusCode, 400);
    assert.equal(sendCalls.length, 0);
  });

  it("POST /notifications/send returns 400 with invalid category", async () => {
    const user = await ctx.createUser();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/notifications/send",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        category: "connection_status",
        title: "Bridge status",
        body: "Not allowed on this endpoint",
      }),
    });

    assert.equal(res.statusCode, 400);
  });

  describe("send body by category", () => {
    async function send(payload: Record<string, unknown>) {
      const user = await ctx.createUser();
      return ctx.app.inject({
        method: "POST",
        url: "/notifications/send",
        headers: { authorization: `Bearer ${user.accessToken}`, "content-type": "application/json" },
        payload: JSON.stringify({ title: "Title", body: "Body", collapseKey: null, ...payload }),
      });
    }

    it("accepts a sesori_inbox push with a priority and passes it on", async () => {
      sendCalls.length = 0;
      const res = await send({ category: "sesori_inbox", priority: "whenever" });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(sendCalls[0]?.payload, {
        category: "sesori_inbox",
        priority: "whenever",
        title: "Title",
        body: "Body",
        collapseKey: null,
      });
    });

    it("rejects a sesori_inbox push without a valid priority", async () => {
      assert.equal((await send({ category: "sesori_inbox" })).statusCode, 400);
      assert.equal((await send({ category: "sesori_inbox", priority: "later" })).statusCode, 400);
    });

    it("rejects a priority on any other category", async () => {
      assert.equal((await send({ category: "agent_urgent", priority: "urgent" })).statusCode, 400);
    });

    it("accepts both agent categories with an agentId in data", async () => {
      for (const category of ["agent_requested", "agent_urgent"]) {
        sendCalls.length = 0;
        const res = await send({ category, data: { category, eventType: "agent_notification", agentId: "agent-7" } });

        assert.equal(res.statusCode, 200, category);
        assert.ok(hasAgentId(sendCalls[0]?.payload, "agent-7"));
      }
    });

    it("keeps the inbox item and its profile in data", async () => {
      const data = {
        category: "sesori_inbox",
        eventType: "inbox_item",
        inboxItemId: "todo-1",
        inboxItemKind: "todo",
        profileId: "profile-1",
      };
      const res = await send({ category: "sesori_inbox", priority: "high", data });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(sendCalls[0]?.payload.data, data);
    });

    it("still accepts the retired session_message category from older bridges", async () => {
      sendCalls.length = 0;
      const data = { category: "session_message", eventType: "agent_turn_completed", sessionId: "s-1" };
      const res = await send({ category: "session_message", data });

      assert.equal(res.statusCode, 200);
      assert.partialDeepStrictEqual(
        sendCalls[0]?.payload,
        { category: "session_message" },
        "a turn completion stays session_message, which NotificationService answers turned_off",
      );
    });

    it("sends a released bridge's failed scheduled-task run as ai_interaction with its task id", async () => {
      sendCalls.length = 0;
      const data = { category: "session_message", eventType: "scheduled_task_run_failed", taskId: "task-9" };
      const res = await send({ category: "session_message", data });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(sendCalls[0]?.payload, {
        category: "ai_interaction",
        title: "Title",
        body: "Body",
        collapseKey: null,
        data,
      });
    });
  });

  it("POST /notifications/dismiss takes the notification back for the signed-in user only", async () => {
    const user = await ctx.createUser();
    const dismiss = (payload: Record<string, unknown>) =>
      ctx.app.inject({
        method: "POST",
        url: "/notifications/dismiss",
        headers: { authorization: `Bearer ${user.accessToken}` },
        payload,
      });

    const res = await dismiss({ collapseKey: "12345" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ok: true });
    assert.deepEqual(dismissCalls, [{ userId: user.userId, collapseKey: "12345" }]);
    assert.equal(sendCalls.length, 0);

    for (const payload of [{}, { collapseKey: "" }, { collapseKey: null }, { collapseKey: "x".repeat(65) }]) {
      assert.equal((await dismiss(payload)).statusCode, 400);
    }
    const anonymous = await ctx.app.inject({
      method: "POST",
      url: "/notifications/dismiss",
      payload: { collapseKey: "12345" },
    });
    assert.equal(anonymous.statusCode, 401);
    assert.equal(dismissCalls.length, 1);
  });

  it("POST /notifications/send returns 401 without auth", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/notifications/send",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({
        category: "ai_interaction",
        title: "Need your input",
        body: "The assistant is waiting for confirmation.",
      }),
    });

    assert.equal(res.statusCode, 401);
  });

  it("POST /internal/bridge-status rejects a missing bridgeId", async () => {
    const user = await ctx.createUser();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/internal/bridge-status",
      headers: {
        "x-relay-secret": "test-relay-secret",
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        userId: user.userId,
        status: "disconnected",
        timestamp: new Date().toISOString(),
      }),
    });

    assert.equal(res.statusCode, 400);
    assert.equal(trackerCalls.length, 0);
  });

  it("POST /internal/bridge-status rejects a malformed bridgeId", async () => {
    const user = await ctx.createUser();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/internal/bridge-status",
      headers: {
        "x-relay-secret": "test-relay-secret",
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        userId: user.userId,
        bridgeId: "not-a-bridge-id",
        status: "connected",
        timestamp: new Date().toISOString(),
      }),
    });

    assert.equal(res.statusCode, 400);
    assert.equal(trackerCalls.length, 0);
  });

  it("POST /internal/bridge-status returns 401 with missing or wrong secret", async () => {
    const user = await ctx.createUser();

    const payload = JSON.stringify({
      userId: user.userId,
      status: "connected",
      timestamp: new Date().toISOString(),
    });

    const missingSecretRes = await ctx.app.inject({
      method: "POST",
      url: "/internal/bridge-status",
      headers: {
        "content-type": "application/json",
      },
      payload,
    });
    assert.equal(missingSecretRes.statusCode, 401);

    const wrongSecretRes = await ctx.app.inject({
      method: "POST",
      url: "/internal/bridge-status",
      headers: {
        "x-relay-secret": "wrong-secret",
        "content-type": "application/json",
      },
      payload,
    });
    assert.equal(wrongSecretRes.statusCode, 401);
  });

  it("POST /internal/bridge-status returns 400 with invalid status", async () => {
    const user = await ctx.createUser();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/internal/bridge-status",
      headers: {
        "x-relay-secret": "test-relay-secret",
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        userId: user.userId,
        bridgeId: "br_invalidstatus1",
        status: "unknown",
        timestamp: new Date().toISOString(),
      }),
    });

    assert.equal(res.statusCode, 400);
  });

  it("POST /internal/bridge-status returns 400 with invalid timestamp", async () => {
    const user = await ctx.createUser();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/internal/bridge-status",
      headers: {
        "x-relay-secret": "test-relay-secret",
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        userId: user.userId,
        bridgeId: "br_invalidtime001",
        status: "connected",
        timestamp: "not-a-date",
      }),
    });

    assert.equal(res.statusCode, 400);
  });

  it("POST /internal/bridge-status updates active non-revoked bridge and notifies per bridge", async () => {
    const user = await ctx.createUser();
    const createRes = await ctx.app.inject({
      method: "POST",
      url: "/auth/bridges",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ name: "Mac", platform: "macos" }),
    });
    const bridge = createRes.json<{ id: string }>();
    const timestamp = "2026-06-08T10:00:00.000Z";

    const res = await ctx.app.inject({
      method: "POST",
      url: "/internal/bridge-status",
      headers: {
        "x-relay-secret": "test-relay-secret",
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        userId: user.userId,
        bridgeId: bridge.id,
        status: "connected",
        timestamp,
      }),
    });

    assert.equal(res.statusCode, 200);
    assert.equal(trackerCalls.length, 1);
    assert.equal(trackerCalls[0]?.userId, user.userId);
    assert.equal(trackerCalls[0]?.bridgeId, bridge.id);
    assert.equal(trackerCalls[0]?.bridgeName, "Mac");
    assert.equal(trackerCalls[0]?.status, "active");

    const listRes = await ctx.app.inject({
      method: "GET",
      url: "/auth/bridges",
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    const list = listRes.json<{ bridges: { id: string; lastSeenAt: string | null; status: string }[] }>();
    assert.equal(list.bridges[0]?.id, bridge.id);
    assert.equal(list.bridges[0]?.lastSeenAt, timestamp);
    assert.equal(list.bridges[0]?.status, "active");
  });

  it("POST /internal/bridge-status heartbeats update lastSeenAt without notifying again", async () => {
    const user = await ctx.createUser();
    const createRes = await ctx.app.inject({
      method: "POST",
      url: "/auth/bridges",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ name: "Mac", platform: "macos" }),
    });
    const bridge = createRes.json<{ id: string }>();

    for (const timestamp of ["2026-06-08T10:00:00.000Z", "2026-06-08T10:01:00.000Z"]) {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/internal/bridge-status",
        headers: {
          "x-relay-secret": "test-relay-secret",
          "content-type": "application/json",
        },
        payload: JSON.stringify({
          userId: user.userId,
          bridgeId: bridge.id,
          status: "connected",
          timestamp,
        }),
      });
      assert.equal(res.statusCode, 200);
    }

    assert.equal(trackerCalls.length, 1);
    assert.equal(trackerCalls[0]?.status, "active");

    const listRes = await ctx.app.inject({
      method: "GET",
      url: "/auth/bridges",
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    const list = listRes.json<{ bridges: { lastSeenAt: string | null }[] }>();
    assert.equal(list.bridges[0]?.lastSeenAt, "2026-06-08T10:01:00.000Z");
  });

  it("POST /internal/bridge-status ignores stale per-bridge events", async () => {
    const user = await ctx.createUser();
    const createRes = await ctx.app.inject({
      method: "POST",
      url: "/auth/bridges",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ name: "Mac", platform: "macos" }),
    });
    const bridge = createRes.json<{ id: string }>();

    for (const event of [
      { status: "connected", timestamp: "2026-06-08T10:01:00.000Z" },
      { status: "disconnected", timestamp: "2026-06-08T10:00:00.000Z" },
    ]) {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/internal/bridge-status",
        headers: {
          "x-relay-secret": "test-relay-secret",
          "content-type": "application/json",
        },
        payload: JSON.stringify({
          userId: user.userId,
          bridgeId: bridge.id,
          status: event.status,
          timestamp: event.timestamp,
        }),
      });
      assert.equal(res.statusCode, 200);
    }

    assert.equal(trackerCalls.length, 1);
    assert.equal(trackerCalls[0]?.status, "active");

    const listRes = await ctx.app.inject({
      method: "GET",
      url: "/auth/bridges",
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    const list = listRes.json<{ bridges: { lastSeenAt: string | null }[] }>();
    assert.equal(list.bridges[0]?.lastSeenAt, "2026-06-08T10:01:00.000Z");
  });

  it("POST /internal/bridge-status rejects timestamps too far in the future", async () => {
    const user = await ctx.createUser();
    const createRes = await ctx.app.inject({
      method: "POST",
      url: "/auth/bridges",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ name: "Mac", platform: "macos" }),
    });
    const bridge = createRes.json<{ id: string }>();

    const futureTimestamp = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/internal/bridge-status",
      headers: {
        "x-relay-secret": "test-relay-secret",
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        userId: user.userId,
        bridgeId: bridge.id,
        status: "connected",
        timestamp: futureTimestamp,
      }),
    });

    assert.equal(res.statusCode, 400);
    assert.equal(trackerCalls.length, 0);
  });

  it("POST /internal/bridge-status notifies on a status flip carrying a tied timestamp", async () => {
    const user = await ctx.createUser();
    const createRes = await ctx.app.inject({
      method: "POST",
      url: "/auth/bridges",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ name: "Mac", platform: "macos" }),
    });
    const bridge = createRes.json<{ id: string }>();
    const timestamp = "2026-06-08T10:00:00.000Z";

    for (const status of ["connected", "disconnected"]) {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/internal/bridge-status",
        headers: {
          "x-relay-secret": "test-relay-secret",
          "content-type": "application/json",
        },
        payload: JSON.stringify({ userId: user.userId, bridgeId: bridge.id, status, timestamp }),
      });
      assert.equal(res.statusCode, 200);
    }

    assert.equal(trackerCalls.length, 2);
    assert.equal(trackerCalls[1]?.status, "inactive");
  });

  it("POST /internal/bridge-status rejects unknown bridge IDs", async () => {
    const user = await ctx.createUser();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/internal/bridge-status",
      headers: {
        "x-relay-secret": "test-relay-secret",
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        userId: user.userId,
        bridgeId: "br_doesNotExist00",
        status: "connected",
        timestamp: new Date().toISOString(),
      }),
    });

    assert.equal(res.statusCode, 404);
    assert.equal(trackerCalls.length, 0);
  });

  it("POST /internal/bridge-status rejects another user's bridge ID", async () => {
    const owner = await ctx.createUser();
    const stranger = await ctx.createUser();
    const createRes = await ctx.app.inject({
      method: "POST",
      url: "/auth/bridges",
      headers: {
        authorization: `Bearer ${owner.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ name: "Mac", platform: "macos" }),
    });
    const bridge = createRes.json<{ id: string }>();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/internal/bridge-status",
      headers: {
        "x-relay-secret": "test-relay-secret",
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        userId: stranger.userId,
        bridgeId: bridge.id,
        status: "connected",
        timestamp: new Date().toISOString(),
      }),
    });

    assert.equal(res.statusCode, 404);
    assert.equal(trackerCalls.length, 0);
  });

  it("POST /internal/bridge-status rejects revoked bridge IDs", async () => {
    const user = await ctx.createUser();
    const createRes = await ctx.app.inject({
      method: "POST",
      url: "/auth/bridges",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ name: "Deleted", platform: "macos" }),
    });
    const bridge = createRes.json<{ id: string }>();
    const deleteRes = await ctx.app.inject({
      method: "DELETE",
      url: `/auth/bridges/${encodeURIComponent(bridge.id)}`,
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    assert.equal(deleteRes.statusCode, 200);

    const res = await ctx.app.inject({
      method: "POST",
      url: "/internal/bridge-status",
      headers: {
        "x-relay-secret": "test-relay-secret",
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        userId: user.userId,
        bridgeId: bridge.id,
        status: "connected",
        timestamp: new Date().toISOString(),
      }),
    });

    assert.equal(res.statusCode, 404);
    assert.equal(trackerCalls.length, 0);
  });
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import type { Messaging } from "firebase-admin/messaging";
import { DeviceTokenKind, NotificationPermission } from "../../src/models/device.js";
import { InboxPriority, NotificationCategory, NotificationSendOutcome } from "../../src/models/notification.js";
import type { DeviceTokenRepository } from "../../src/repositories/device-token-repo.js";
import {
  NotificationService,
  type NotificationPayload,
  type NotificationSettingsResolver,
} from "../../src/services/notification-service.js";

// These tokens carry no deviceId, so category filtering leaves them all deliverable.
const allowAllSettings: NotificationSettingsResolver = {
  resolveNotificationsByDevice: async () => new Map(),
};

type MockResponse = { success: boolean; error?: { code: string } };
// kind is optional so a row written before the backfill can be modelled.
type MockToken = {
  userId: string;
  token: string;
  kind?: DeviceTokenKind;
  platform: string;
  deviceId?: string;
  notificationPermission?: NotificationPermission;
  updatedAt?: Date;
};

function createMockMessaging(responses: MockResponse[]) {
  const calls: unknown[][] = [];

  const messaging = {
    sendEach: async (messages: unknown[]) => {
      calls.push(messages);
      return {
        successCount: responses.filter((r) => r.success).length,
        failureCount: responses.filter((r) => !r.success).length,
        responses: responses.map((r) => ({
          success: r.success,
          error: r.error ? { code: r.error.code } : undefined,
        })),
      };
    },
  } as unknown as Messaging;

  return { messaging, calls };
}

function createMockDeviceTokenRepo(tokens: MockToken[]) {
  let stored = [...tokens];

  const repo = {
    findByUserId: async (userId: string) =>
      stored.filter((t) => t.userId === userId).map((t) => ({ updatedAt: new Date(), ...t })),
    deleteByTokens: async (tokensToDelete: string[]) => {
      stored = stored.filter((t) => !tokensToDelete.includes(t.token));
    },
  } as unknown as DeviceTokenRepository;

  return {
    repo,
    getStoredTokens: () => [...stored],
  };
}

const payload: NotificationPayload = {
  category: NotificationCategory.AiInteraction,
  title: "New update",
  body: "You have a new message",
  collapseKey: "updates-collapse",
  data: {
    category: "ai_interaction",
    eventType: "agent_turn_completed",
    sessionId: "session-123",
    projectId: "/Users/alexandrudochioiu/sesori-ai/sesori_apps_monorepo",
  },
};

describe("NotificationService", () => {
  it("exposes whether Firebase messaging is available", () => {
    const tokenRepo = createMockDeviceTokenRepo([]);
    const messaging = createMockMessaging([]);

    assert.equal(new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings).isAvailable, true);
    assert.equal(new NotificationService(tokenRepo.repo, null, allowAllSettings).isAvailable, false);
  });

  it("sends to all user tokens and returns success count", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios" },
      { userId: "user-1", token: "token-b", platform: "android" },
    ]);
    const messaging = createMockMessaging([{ success: true }, { success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    const result = await service.sendToUser("user-1", payload);

    assert.deepEqual(result, { devicesNotified: 2, retryableFailures: 0, outcome: NotificationSendOutcome.Sent });
    assert.equal(messaging.calls.length, 1);
    assert.equal(messaging.calls[0]?.length, 2);

    const firstMessage = messaging.calls[0]?.[0] as { token?: string };
    const secondMessage = messaging.calls[0]?.[1] as { token?: string };
    assert.equal(firstMessage.token, "token-a");
    assert.equal(secondMessage.token, "token-b");
  });

  it("sends a fid message to FID rows and a token message to token rows in one batch", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", kind: DeviceTokenKind.RegistrationToken, platform: "ios" },
      { userId: "user-1", token: "fid-b", kind: DeviceTokenKind.InstallationId, platform: "ios" },
      { userId: "user-1", token: "token-without-kind", platform: "android" },
    ]);
    const messaging = createMockMessaging([{ success: true }, { success: true }, { success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    const result = await service.sendToUser("user-1", payload);

    assert.deepEqual(result, { devicesNotified: 3, retryableFailures: 0, outcome: NotificationSendOutcome.Sent });
    assert.equal(messaging.calls.length, 1);
    const targets = (messaging.calls[0] ?? []).map((message) => {
      const { token, fid } = message as { token?: string; fid?: string };
      return { token, fid };
    });
    assert.deepEqual(targets, [
      { token: "token-a", fid: undefined },
      { token: undefined, fid: "fid-b" },
      { token: "token-without-kind", fid: undefined },
    ]);
    const fidMessage = messaging.calls[0]?.[1] as { notification?: unknown; data?: unknown };
    assert.deepEqual(fidMessage.notification, { title: payload.title, body: payload.body });
    assert.equal((fidMessage.data as { category?: string }).category, payload.category);
  });

  it("deletes a FID row when Firebase reports the installation ID not registered", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-live", kind: DeviceTokenKind.RegistrationToken, platform: "ios" },
      { userId: "user-1", token: "fid-stale", kind: DeviceTokenKind.InstallationId, platform: "ios" },
      { userId: "user-1", token: "fid-live", kind: DeviceTokenKind.InstallationId, platform: "android" },
    ]);
    const messaging = createMockMessaging([
      { success: true },
      { success: false, error: { code: "messaging/installation-id-not-registered" } },
      { success: true },
    ]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    const result = await service.sendToUser("user-1", payload);

    assert.deepEqual(result, { devicesNotified: 2, retryableFailures: 0, outcome: NotificationSendOutcome.Sent });
    assert.deepEqual(
      tokenRepo.getStoredTokens().map((t) => t.token),
      ["token-live", "fid-live"],
    );
  });

  it("flattens projectId into FCM data payload", async () => {
    const tokenRepo = createMockDeviceTokenRepo([{ userId: "user-1", token: "token-a", platform: "ios" }]);
    const messaging = createMockMessaging([{ success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    await service.sendToUser("user-1", payload);

    const firstMessage = messaging.calls[0]?.[0] as { data?: Record<string, string> };
    assert.deepEqual(firstMessage.data, {
      category: "ai_interaction",
      eventType: "agent_turn_completed",
      sessionId: "session-123",
      projectId: "/Users/alexandrudochioiu/sesori-ai/sesori_apps_monorepo",
    });
  });

  it("flattens bridgeId into FCM data payload", async () => {
    const tokenRepo = createMockDeviceTokenRepo([{ userId: "user-1", token: "token-a", platform: "ios" }]);
    const messaging = createMockMessaging([{ success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    await service.sendToUser("user-1", {
      ...payload,
      data: { category: "ai_interaction", sessionId: "session-123", bridgeId: "br_bridge0001" },
    });

    const firstMessage = messaging.calls[0]?.[0] as { data?: Record<string, string> };
    assert.deepEqual(firstMessage.data, {
      category: "ai_interaction",
      sessionId: "session-123",
      bridgeId: "br_bridge0001",
    });
  });

  it("flattens taskId into FCM data payload", async () => {
    const tokenRepo = createMockDeviceTokenRepo([{ userId: "user-1", token: "token-a", platform: "ios" }]);
    const messaging = createMockMessaging([{ success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    await service.sendToUser("user-1", {
      ...payload,
      data: {
        category: "ai_interaction",
        eventType: "scheduled_task_run_failed",
        bridgeId: "br_bridge0001",
        taskId: "task-123",
      },
    });

    const firstMessage = messaging.calls[0]?.[0] as { data?: Record<string, string> };
    assert.deepEqual(firstMessage.data, {
      category: "ai_interaction",
      eventType: "scheduled_task_run_failed",
      bridgeId: "br_bridge0001",
      taskId: "task-123",
    });
  });

  it("sets a session-scoped Android tag and iOS apns-collapse-id from the collapse key", async () => {
    const tokenRepo = createMockDeviceTokenRepo([{ userId: "user-1", token: "token-a", platform: "android" }]);
    const messaging = createMockMessaging([{ success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    await service.sendToUser("user-1", payload);

    const firstMessage = messaging.calls[0]?.[0] as {
      android?: { notification?: { tag?: string; channelId?: string } };
      apns?: { headers?: Record<string, string> };
    };
    assert.equal(firstMessage.android?.notification?.tag, payload.collapseKey);
    assert.equal(firstMessage.android?.notification?.channelId, payload.category);
    assert.equal(firstMessage.apns?.headers?.["apns-collapse-id"], payload.collapseKey);
  });

  it("keeps the FCM collapse key shared and replaces connection-status pushes per bridge", async () => {
    const tokenRepo = createMockDeviceTokenRepo([{ userId: "user-1", token: "token-a", platform: "android" }]);
    const messaging = createMockMessaging([{ success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    await service.sendToUser("user-1", {
      category: NotificationCategory.ConnectionStatus,
      title: "dev-laptop is online",
      body: "Your computer has reconnected.",
      collapseKey: "connection_status",
      trayKey: "connection_status:br_bridge0001",
      excludedDeviceIds: new Set<string>(),
    });

    const firstMessage = messaging.calls[0]?.[0] as {
      android?: { collapseKey?: string; notification?: { tag?: string } };
      apns?: { headers?: Record<string, string> };
    };
    assert.equal(firstMessage.android?.collapseKey, "connection_status");
    assert.equal(firstMessage.android?.notification?.tag, "connection_status:br_bridge0001");
    assert.equal(firstMessage.apns?.headers?.["apns-collapse-id"], "connection_status:br_bridge0001");
  });

  it("omits the Android tag and apns-collapse-id when the collapse key is empty", async () => {
    const tokenRepo = createMockDeviceTokenRepo([{ userId: "user-1", token: "token-a", platform: "android" }]);
    const messaging = createMockMessaging([{ success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    await service.sendToUser("user-1", { ...payload, collapseKey: "" });

    const firstMessage = messaging.calls[0]?.[0] as {
      android?: { notification?: { tag?: string } };
      apns?: { headers?: Record<string, string> };
    };
    assert.equal(firstMessage.android?.notification?.tag, undefined);
    assert.equal(firstMessage.apns?.headers, undefined);
  });

  it("returns 0 and does not call messaging when user has no tokens", async () => {
    const tokenRepo = createMockDeviceTokenRepo([{ userId: "another-user", token: "token-x", platform: "ios" }]);
    const messaging = createMockMessaging([{ success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    const result = await service.sendToUser("user-1", payload);

    assert.deepEqual(result, { devicesNotified: 0, retryableFailures: 0, outcome: NotificationSendOutcome.NoDevice });
    assert.equal(messaging.calls.length, 0);
  });

  it("deletes stale token when Firebase reports not-registered", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-live", platform: "ios" },
      { userId: "user-1", token: "token-stale", platform: "android" },
    ]);
    const messaging = createMockMessaging([
      { success: true },
      { success: false, error: { code: "messaging/registration-token-not-registered" } },
    ]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    const result = await service.sendToUser("user-1", payload);

    assert.deepEqual(result, { devicesNotified: 1, retryableFailures: 0, outcome: NotificationSendOutcome.Sent });
    assert.deepEqual(
      tokenRepo.getStoredTokens().map((t) => t.token),
      ["token-live"],
    );
  });

  it("deletes all stale tokens when every send fails with token errors", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-stale-a", platform: "ios" },
      { userId: "user-1", token: "token-stale-b", platform: "android" },
    ]);
    const messaging = createMockMessaging([
      { success: false, error: { code: "messaging/registration-token-not-registered" } },
      { success: false, error: { code: "messaging/invalid-registration-token" } },
    ]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    const result = await service.sendToUser("user-1", payload);

    assert.deepEqual(result, { devicesNotified: 0, retryableFailures: 0, outcome: NotificationSendOutcome.NoDevice });
    assert.deepEqual(tokenRepo.getStoredTokens(), []);
  });

  it("does not start stale-token cleanup after delivery is aborted", async () => {
    const tokenRepo = createMockDeviceTokenRepo([{ userId: "user-1", token: "token-stale", platform: "ios" }]);
    const abortController = new AbortController();
    const messaging = {
      sendEach: async () => {
        abortController.abort();
        return {
          successCount: 0,
          failureCount: 1,
          responses: [
            {
              success: false,
              error: { code: "messaging/registration-token-not-registered" },
            },
          ],
        };
      },
    } as unknown as Messaging;
    const service = new NotificationService(tokenRepo.repo, messaging, allowAllSettings);

    await assert.rejects(() => service.sendToUser("user-1", payload, abortController.signal), {
      name: "AbortError",
    });
    assert.deepEqual(
      tokenRepo.getStoredTokens().map((token) => token.token),
      ["token-stale"],
    );
  });

  it("logs non-token Firebase errors and keeps the token", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-live", platform: "ios" },
      { userId: "user-1", token: "token-keep", platform: "android" },
    ]);
    const messaging = createMockMessaging([
      { success: true },
      { success: false, error: { code: "messaging/internal-error" } },
    ]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    const originalWarn = console.warn;
    const warns: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warns.push(args);
    };

    try {
      const result = await service.sendToUser("user-1", payload);
      assert.deepEqual(result, { devicesNotified: 1, retryableFailures: 1, outcome: NotificationSendOutcome.Sent });
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(warns.length, 1);
    assert.deepEqual(warns[0]?.[1], {
      tokenFingerprint: createHash("sha256").update("token-keep").digest("hex").slice(0, 12),
      code: "messaging/internal-error",
    });
    assert.equal(JSON.stringify(warns).includes("token-keep"), false);
    assert.deepEqual(
      tokenRepo.getStoredTokens().map((t) => t.token),
      ["token-live", "token-keep"],
    );
  });

  it("returns 0 when Firebase messaging is not configured", async () => {
    const tokenRepo = createMockDeviceTokenRepo([{ userId: "user-1", token: "token-a", platform: "ios" }]);
    const service = new NotificationService(tokenRepo.repo, null, allowAllSettings);

    const result = await service.sendToUser("user-1", payload);

    assert.deepEqual(result, { devicesNotified: 0, retryableFailures: 0, outcome: NotificationSendOutcome.PushError });
  });

  describe("send outcome", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const recent = new Date();
    const stale = new Date(Date.now() - 31 * DAY_MS);

    async function outcomeFor(tokens: MockToken[], responses?: MockResponse[]) {
      const tokenRepo = createMockDeviceTokenRepo(tokens);
      const messaging = createMockMessaging(responses ?? tokens.map(() => ({ success: true })));
      const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);
      return (await service.sendToUser("user-1", payload)).outcome;
    }

    it("answers permission_denied when every accepting device has permission denied", async () => {
      const outcome = await outcomeFor([
        { userId: "user-1", token: "a", platform: "ios", notificationPermission: NotificationPermission.Denied },
        { userId: "user-1", token: "b", platform: "ios", notificationPermission: NotificationPermission.Denied },
      ]);
      assert.equal(outcome, NotificationSendOutcome.PermissionDenied);
    });

    it("answers inactive_devices when every accepting device was last seen over 30 days ago", async () => {
      const outcome = await outcomeFor([{ userId: "user-1", token: "a", platform: "ios", updatedAt: stale }]);
      assert.equal(outcome, NotificationSendOutcome.InactiveDevices);
    });

    it("answers inactive_devices for a fresh denied device plus a stale permitted one", async () => {
      const outcome = await outcomeFor([
        {
          userId: "user-1",
          token: "fresh-denied",
          platform: "ios",
          notificationPermission: NotificationPermission.Denied,
          updatedAt: recent,
        },
        {
          userId: "user-1",
          token: "stale-granted",
          platform: "android",
          notificationPermission: NotificationPermission.Granted,
          updatedAt: stale,
        },
      ]);
      assert.equal(outcome, NotificationSendOutcome.InactiveDevices);
    });

    it("answers sent when one accepting device is permitted and recent", async () => {
      const outcome = await outcomeFor([
        { userId: "user-1", token: "denied", platform: "ios", notificationPermission: NotificationPermission.Denied },
        { userId: "user-1", token: "unknown", platform: "android", updatedAt: recent },
      ]);
      assert.equal(outcome, NotificationSendOutcome.Sent);
    });

    it("judges only the devices FCM accepted", async () => {
      const outcome = await outcomeFor(
        [
          { userId: "user-1", token: "rejected-recent", platform: "ios", updatedAt: recent },
          { userId: "user-1", token: "accepted-stale", platform: "ios", updatedAt: stale },
        ],
        [{ success: false, error: { code: "messaging/internal-error" } }, { success: true }],
      );
      assert.equal(outcome, NotificationSendOutcome.InactiveDevices);
    });

    it("answers push_error when FCM accepts none and live rows remain", async () => {
      const outcome = await outcomeFor(
        [
          { userId: "user-1", token: "a", platform: "ios" },
          { userId: "user-1", token: "b", platform: "ios" },
        ],
        [
          { success: false, error: { code: "messaging/internal-error" } },
          { success: false, error: { code: "messaging/registration-token-not-registered" } },
        ],
      );
      assert.equal(outcome, NotificationSendOutcome.PushError);
    });
  });

  it("flattens agentId into FCM data payload", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios", deviceId: "550e8400-e29b-41d4-a716-446655440000" },
    ]);
    const messaging = createMockMessaging([{ success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    await service.sendToUser("user-1", {
      ...payload,
      category: NotificationCategory.AgentRequested,
      data: { category: "agent_requested", eventType: "agent_notification", agentId: "agent-7" },
    });

    const message = messaging.calls[0]?.[0] as { data?: Record<string, string> };
    assert.equal(message.data?.agentId, "agent-7");
  });

  it("flattens the inbox item and its profile into FCM data payload", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios", deviceId: "device-a" },
    ]);
    const messaging = createMockMessaging([{ success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);
    const data = {
      category: "sesori_inbox",
      eventType: "inbox_item",
      inboxItemId: "todo-1",
      inboxItemKind: "todo",
      profileId: "profile-1",
    };

    await service.sendToUser("user-1", {
      category: NotificationCategory.SesoriInbox,
      priority: InboxPriority.Urgent,
      title: "Sesori",
      body: "A new To-do",
      collapseKey: "12345",
      data,
    });

    const message = messaging.calls[0]?.[0] as { data?: unknown };
    assert.deepEqual(message.data, data);
  });

  it("dismisses with a silent push to every device of that user that gets Sesori notifications", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "android", deviceId: "device-a" },
      {
        userId: "user-1",
        token: "fid-b",
        kind: DeviceTokenKind.InstallationId,
        platform: "ios",
        deviceId: "device-b",
      },
      { userId: "user-1", token: "token-old-app", platform: "ios" },
      { userId: "user-2", token: "token-other-user", platform: "ios", deviceId: "device-c" },
    ]);
    const messaging = createMockMessaging([{ success: true }, { success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);

    await service.dismissForUser({ userId: "user-1", collapseKey: "12345" });

    const silent = {
      data: { category: "sesori_inbox", eventType: "notification_dismissed", collapseKey: "12345" },
      apns: {
        headers: { "apns-push-type": "background", "apns-priority": "5" },
        payload: { aps: { contentAvailable: true } },
      },
    };
    // Exact messages: neither may carry a title or body.
    assert.deepEqual(messaging.calls, [
      [
        { token: "token-a", ...silent },
        { fid: "fid-b", ...silent },
      ],
    ]);
  });

  it("dismisses only the announcement it names when the item was announced again", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "android", deviceId: "device-a" },
    ]);
    const messaging = createMockMessaging([{ success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, allowAllSettings);
    const announce = (collapseKey: string) =>
      service.sendToUser("user-1", {
        category: NotificationCategory.SesoriInbox,
        priority: InboxPriority.Urgent,
        title: "Sesori",
        body: "Sign the form",
        collapseKey,
        data: { category: "sesori_inbox", inboxItemId: "todo-1" },
      });

    await announce("first");
    await announce("second");
    await service.dismissForUser({ userId: "user-1", collapseKey: "first" });

    const [first, second, dismissal] = messaging.calls.map(
      ([message]) =>
        message as { data: Record<string, string>; android?: { notification: { tag: string } }; apns: unknown },
    );
    assert.equal(first?.android?.notification.tag, "first");
    assert.equal(second?.android?.notification.tag, "second");
    assert.partialDeepStrictEqual(second?.apns, { headers: { "apns-collapse-id": "second" } });
    assert.equal(first?.data.inboxItemId, second?.data.inboxItemId);
    assert.equal(dismissal?.data.collapseKey, "first");
  });

  it("dismisses nothing without a device, without FCM, or when FCM refuses", async (t) => {
    const noDevices = createMockMessaging([]);
    await new NotificationService(
      createMockDeviceTokenRepo([]).repo,
      noDevices.messaging,
      allowAllSettings,
    ).dismissForUser({ userId: "user-1", collapseKey: "12345" });
    assert.equal(noDevices.calls.length, 0);

    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios", deviceId: "device-a" },
    ]);
    await new NotificationService(tokenRepo.repo, null, allowAllSettings).dismissForUser({
      userId: "user-1",
      collapseKey: "12345",
    });

    const warn = t.mock.method(console, "warn", () => {});
    const refusing = createMockMessaging([{ success: false, error: { code: "messaging/internal-error" } }]);
    await new NotificationService(tokenRepo.repo, refusing.messaging, allowAllSettings).dismissForUser({
      userId: "user-1",
      collapseKey: "12345",
    });
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(JSON.stringify(warn.mock.calls[0]?.arguments).includes("user-1"), false);
    assert.equal(tokenRepo.getStoredTokens().length, 1);
  });
});

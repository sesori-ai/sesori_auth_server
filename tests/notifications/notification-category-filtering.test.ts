import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Messaging } from "firebase-admin/messaging";
import { InboxPriority, NotificationCategory, NotificationSendOutcome } from "../../src/models/notification.js";
import {
  InboxThreshold,
  NOTIFICATION_SETTINGS_DEFAULTS,
  type NotificationSettings,
} from "../../src/models/settings.js";
import type { DeviceTokenRepository } from "../../src/repositories/device-token-repo.js";
import {
  NotificationService,
  type NotificationPayload,
  type NotificationSettingsResolver,
} from "../../src/services/notification-service.js";

type MockResponse = { success: boolean; error?: { code: string } };
type MockToken = { userId: string; token: string; platform: string; deviceId?: string | null };

const DEVICE_A = "550e8400-e29b-41d4-a716-446655440000";
const DEVICE_B = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";

function createMockMessaging(responses: MockResponse[]) {
  const calls: unknown[][] = [];

  const messaging = {
    // FCM returns exactly one response per message sent, so align to what was
    // actually delivered. Counting the canned responses instead would let a
    // test report deliveries for tokens that filtering had dropped.
    sendEach: async (messages: unknown[]) => {
      calls.push(messages);
      const delivered = responses.slice(0, messages.length);
      return {
        successCount: delivered.filter((r) => r.success).length,
        failureCount: delivered.filter((r) => !r.success).length,
        responses: delivered.map((r) => ({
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

  return { repo, getStoredTokens: () => [...stored] };
}

function createMockSettingsResolver(
  byDevice: Record<string, Partial<NotificationSettings>>,
): NotificationSettingsResolver {
  return {
    resolveNotificationsByDevice: async () =>
      new Map(
        Object.entries(byDevice).map(([deviceId, overrides]) => [
          deviceId,
          { ...NOTIFICATION_SETTINGS_DEFAULTS, ...overrides },
        ]),
      ),
  };
}

function buildPayload(category: NotificationCategory): NotificationPayload {
  const content = { title: "Title", body: "Body", collapseKey: null };
  if (category === NotificationCategory.ConnectionStatus) {
    return { ...content, category, excludedDeviceIds: new Set<string>(), trayKey: "connection_status:br_bridge0001" };
  }

  if (category === NotificationCategory.SesoriInbox) {
    return buildInboxPayload(InboxPriority.High);
  }

  return { ...content, category };
}

function buildInboxPayload(priority: InboxPriority): NotificationPayload {
  return { title: "Title", body: "Body", collapseKey: null, category: NotificationCategory.SesoriInbox, priority };
}

function failingSettingsResolver(): NotificationSettingsResolver {
  return {
    resolveNotificationsByDevice: async () => {
      throw new Error("settings unavailable");
    },
  };
}

function sentTokens(calls: unknown[][]): string[] {
  return (calls[0] ?? []).map((message) => (message as { token: string }).token);
}

describe("NotificationService category filtering", () => {
  it("drops a device that disabled the category", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios", deviceId: DEVICE_A },
    ]);
    const messaging = createMockMessaging([]);
    const settings = createMockSettingsResolver({ [DEVICE_A]: { aiInteraction: false } });
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

    const result = await service.sendToUser("user-1", buildPayload(NotificationCategory.AiInteraction));

    assert.deepEqual(result, { devicesNotified: 0, retryableFailures: 0, outcome: NotificationSendOutcome.TurnedOff });
    assert.equal(messaging.calls.length, 0, "FCM must not be called when every device opted out");
  });

  it("delivers to a device that left the category enabled", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios", deviceId: DEVICE_A },
    ]);
    const messaging = createMockMessaging([{ success: true }]);
    const settings = createMockSettingsResolver({ [DEVICE_A]: { systemUpdate: false } });
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

    const result = await service.sendToUser("user-1", buildPayload(NotificationCategory.AiInteraction));

    assert.equal(result.devicesNotified, 1);
    assert.deepEqual(sentTokens(messaging.calls), ["token-a"]);
  });

  it("filters per device rather than per user", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios", deviceId: DEVICE_A },
      { userId: "user-1", token: "token-b", platform: "android", deviceId: DEVICE_B },
    ]);
    const messaging = createMockMessaging([{ success: true }]);
    const settings = createMockSettingsResolver({
      [DEVICE_A]: { aiInteraction: false },
      [DEVICE_B]: { aiInteraction: true },
    });
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

    await service.sendToUser("user-1", buildPayload(NotificationCategory.AiInteraction));

    assert.deepEqual(sentTokens(messaging.calls), ["token-b"]);
  });

  it("delivers to a token that has no deviceId yet", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "legacy-token", platform: "ios", deviceId: null },
      { userId: "user-1", token: "token-a", platform: "android", deviceId: DEVICE_A },
    ]);
    const messaging = createMockMessaging([{ success: true }]);
    const settings = createMockSettingsResolver({ [DEVICE_A]: { aiInteraction: false } });
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

    await service.sendToUser("user-1", buildPayload(NotificationCategory.AiInteraction));

    assert.deepEqual(sentTokens(messaging.calls), ["legacy-token"]);
  });

  it("delivers to a device that has stored no settings at all", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios", deviceId: DEVICE_A },
    ]);
    const messaging = createMockMessaging([{ success: true }]);
    const settings = createMockSettingsResolver({});
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

    const result = await service.sendToUser("user-1", buildPayload(NotificationCategory.AiInteraction));

    assert.deepEqual(sentTokens(messaging.calls), ["token-a"]);
    assert.equal(result.devicesNotified, 1);
  });

  it("honours the connection status toggle used by bridge state changes", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios", deviceId: DEVICE_A },
    ]);
    const messaging = createMockMessaging([]);
    const settings = createMockSettingsResolver({ [DEVICE_A]: { connectionStatus: false } });
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

    const result = await service.sendToUser("user-1", buildPayload(NotificationCategory.ConnectionStatus));

    assert.equal(result.devicesNotified, 0);
    assert.equal(messaging.calls.length, 0);
  });

  it("honours the system update toggle used by activation reminders", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios", deviceId: DEVICE_A },
    ]);
    const messaging = createMockMessaging([]);
    const settings = createMockSettingsResolver({ [DEVICE_A]: { systemUpdate: false } });
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

    const result = await service.sendToUser("user-1", buildPayload(NotificationCategory.SystemUpdate));

    assert.equal(result.devicesNotified, 0);
    assert.equal(messaging.calls.length, 0);
  });

  // Stale-token cleanup indexes FCM responses positionally, so it has to line up
  // with the filtered list; against the unfiltered list it would delete the wrong
  // device's token.
  it("maps stale-token cleanup back to the filtered tokens", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios", deviceId: DEVICE_A },
      { userId: "user-1", token: "token-b", platform: "android", deviceId: DEVICE_B },
    ]);
    const messaging = createMockMessaging([
      { success: false, error: { code: "messaging/registration-token-not-registered" } },
    ]);
    const settings = createMockSettingsResolver({
      [DEVICE_A]: { aiInteraction: true },
      [DEVICE_B]: { aiInteraction: false },
    });
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

    await service.sendToUser("user-1", buildPayload(NotificationCategory.AiInteraction));

    assert.deepEqual(
      tokenRepo.getStoredTokens().map((t) => t.token),
      ["token-b"],
      "the opted-out device's token must survive; only the delivered stale token is removed",
    );
  });

  // data.category is not enum-checked, so letting it through would deliver a
  // category the device opted out of while filtering ran on the top-level one.
  it("never lets data.category override the category that was filtered", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios", deviceId: DEVICE_A },
    ]);
    const messaging = createMockMessaging([{ success: true }]);
    const settings = createMockSettingsResolver({
      [DEVICE_A]: { aiInteraction: true, systemUpdate: false, connectionStatus: false },
    });
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

    await service.sendToUser("user-1", {
      category: NotificationCategory.AiInteraction,
      title: "Action required",
      body: "Approve this command",
      collapseKey: null,
      data: { category: NotificationCategory.ConnectionStatus, sessionId: "session-1" },
    });

    const message = messaging.calls[0]?.[0] as { data?: Record<string, string> };
    assert.equal(message.data?.category, NotificationCategory.AiInteraction);
    assert.equal(message.data?.sessionId, "session-1", "other data fields still pass through");
  });

  it("delivers unfiltered when the settings lookup fails", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios", deviceId: DEVICE_A },
    ]);
    const messaging = createMockMessaging([{ success: true }]);
    let resolverCalls = 0;
    const settings: NotificationSettingsResolver = {
      resolveNotificationsByDevice: async () => {
        resolverCalls += 1;
        throw new Error("settings unavailable");
      },
    };
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

    const result = await service.sendToUser("user-1", buildPayload(NotificationCategory.AiInteraction));

    assert.equal(resolverCalls, 1, "the failing settings read must actually have been attempted");
    assert.deepEqual(sentTokens(messaging.calls), ["token-a"]);
    assert.equal(result.devicesNotified, 1);
  });

  it("does not query settings when no token carries a deviceId", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "legacy-a", platform: "ios", deviceId: null },
      { userId: "user-1", token: "legacy-b", platform: "android" },
    ]);
    const messaging = createMockMessaging([{ success: true }, { success: true }]);
    let resolverCalls = 0;
    const settings: NotificationSettingsResolver = {
      resolveNotificationsByDevice: async () => {
        resolverCalls += 1;
        return new Map();
      },
    };
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

    const result = await service.sendToUser("user-1", buildPayload(NotificationCategory.AiInteraction));

    assert.deepEqual(sentTokens(messaging.calls), ["legacy-a", "legacy-b"]);
    assert.equal(result.devicesNotified, 2);
    assert.equal(resolverCalls, 0);
  });

  it("does not query settings when the user has no tokens", async () => {
    const tokenRepo = createMockDeviceTokenRepo([]);
    const messaging = createMockMessaging([]);
    let resolverCalls = 0;
    const settings: NotificationSettingsResolver = {
      resolveNotificationsByDevice: async () => {
        resolverCalls += 1;
        return new Map();
      },
    };
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

    const result = await service.sendToUser("user-1", buildPayload(NotificationCategory.AiInteraction));

    assert.deepEqual(result, { devicesNotified: 0, retryableFailures: 0, outcome: NotificationSendOutcome.NoDevice });
    assert.equal(resolverCalls, 0);
  });

  it("sends an inbox item only at or above each device's threshold", async () => {
    const cases: { threshold: InboxThreshold; delivered: InboxPriority[] }[] = [
      { threshold: InboxThreshold.Off, delivered: [] },
      { threshold: InboxThreshold.Urgent, delivered: [InboxPriority.Urgent] },
      { threshold: InboxThreshold.High, delivered: [InboxPriority.Urgent, InboxPriority.High] },
      { threshold: InboxThreshold.Normal, delivered: [InboxPriority.Urgent, InboxPriority.High, InboxPriority.Normal] },
      { threshold: InboxThreshold.All, delivered: Object.values(InboxPriority) },
    ];
    for (const { threshold, delivered } of cases) {
      for (const priority of Object.values(InboxPriority)) {
        const tokenRepo = createMockDeviceTokenRepo([
          { userId: "user-1", token: "token-a", platform: "ios", deviceId: DEVICE_A },
        ]);
        const messaging = createMockMessaging([{ success: true }]);
        const settings = createMockSettingsResolver({ [DEVICE_A]: { inboxThreshold: threshold } });
        const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

        const result = await service.sendToUser("user-1", buildInboxPayload(priority));

        const expected = delivered.includes(priority)
          ? NotificationSendOutcome.Sent
          : NotificationSendOutcome.TurnedOff;
        assert.equal(result.outcome, expected, `${priority} at threshold ${threshold}`);
      }
    }
  });

  it("silences each agent category with its own toggle", async () => {
    const cases = [
      { category: NotificationCategory.AgentRequested, toggle: "agentRequested" },
      { category: NotificationCategory.AgentUrgent, toggle: "agentUrgent" },
    ] as const;
    for (const { category, toggle } of cases) {
      const tokenRepo = createMockDeviceTokenRepo([
        { userId: "user-1", token: "token-a", platform: "ios", deviceId: DEVICE_A },
      ]);
      const messaging = createMockMessaging([{ success: true }]);
      const settings = createMockSettingsResolver({ [DEVICE_A]: { [toggle]: false } });
      const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

      const result = await service.sendToUser("user-1", buildPayload(category));

      assert.equal(result.outcome, NotificationSendOutcome.TurnedOff, category);
      assert.equal(messaging.calls.length, 0);
    }
  });

  it("skips legacy tokens for a new category and applies defaults to a device without settings", async () => {
    for (const payload of [buildInboxPayload(InboxPriority.Whenever), buildInboxPayload(InboxPriority.High)]) {
      const tokenRepo = createMockDeviceTokenRepo([
        { userId: "user-1", token: "legacy-token", platform: "ios", deviceId: null },
        { userId: "user-1", token: "token-a", platform: "android", deviceId: DEVICE_A },
      ]);
      const messaging = createMockMessaging([{ success: true }]);
      const service = new NotificationService(tokenRepo.repo, messaging.messaging, createMockSettingsResolver({}));

      const result = await service.sendToUser("user-1", payload);

      if (payload.category === NotificationCategory.SesoriInbox && payload.priority === InboxPriority.Whenever) {
        assert.equal(result.outcome, NotificationSendOutcome.TurnedOff, "the default threshold, high, drops whenever");
        assert.equal(messaging.calls.length, 0);
      } else {
        assert.equal(result.outcome, NotificationSendOutcome.Sent);
        assert.deepEqual(sentTokens(messaging.calls), ["token-a"], "the legacy token is never sent to");
      }
    }
  });

  it("skips legacy tokens for agent categories in a mixed account", async () => {
    for (const category of [NotificationCategory.AgentRequested, NotificationCategory.AgentUrgent]) {
      const tokenRepo = createMockDeviceTokenRepo([
        { userId: "user-1", token: "legacy-token", platform: "ios", deviceId: null },
        { userId: "user-1", token: "token-a", platform: "android", deviceId: DEVICE_A },
      ]);
      const messaging = createMockMessaging([{ success: true }]);
      const service = new NotificationService(tokenRepo.repo, messaging.messaging, createMockSettingsResolver({}));

      await service.sendToUser("user-1", buildPayload(category));

      assert.deepEqual(sentTokens(messaging.calls), ["token-a"], category);
    }
  });

  it("answers no_device for a new category when every token is legacy", async () => {
    for (const payload of [
      buildInboxPayload(InboxPriority.Urgent),
      buildPayload(NotificationCategory.AgentRequested),
      buildPayload(NotificationCategory.AgentUrgent),
    ]) {
      const tokenRepo = createMockDeviceTokenRepo([
        { userId: "user-1", token: "legacy-a", platform: "ios", deviceId: null },
        { userId: "user-1", token: "legacy-b", platform: "android" },
      ]);
      const messaging = createMockMessaging([{ success: true }, { success: true }]);
      let resolverCalls = 0;
      const settings: NotificationSettingsResolver = {
        resolveNotificationsByDevice: async () => {
          resolverCalls += 1;
          return new Map();
        },
      };
      const service = new NotificationService(tokenRepo.repo, messaging.messaging, settings);

      const result = await service.sendToUser("user-1", payload);

      assert.deepEqual(result, { devicesNotified: 0, retryableFailures: 0, outcome: NotificationSendOutcome.NoDevice });
      assert.equal(messaging.calls.length, 0);
      assert.equal(resolverCalls, 0);
    }
  });

  it("keeps legacy tokens delivering for legacy categories in a mixed account", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "legacy-token", platform: "ios", deviceId: null },
      { userId: "user-1", token: "token-a", platform: "android", deviceId: DEVICE_A },
    ]);
    const messaging = createMockMessaging([{ success: true }, { success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, createMockSettingsResolver({}));

    await service.sendToUser("user-1", buildPayload(NotificationCategory.AiInteraction));

    assert.deepEqual(sentTokens(messaging.calls), ["legacy-token", "token-a"]);
  });

  it("sends nothing and answers push_error when settings fail for a new category", async () => {
    for (const payload of [
      buildInboxPayload(InboxPriority.Whenever),
      buildInboxPayload(InboxPriority.Urgent),
      buildPayload(NotificationCategory.AgentUrgent),
    ]) {
      const tokenRepo = createMockDeviceTokenRepo([
        { userId: "user-1", token: "token-a", platform: "ios", deviceId: DEVICE_A },
      ]);
      const messaging = createMockMessaging([{ success: true }]);
      const service = new NotificationService(tokenRepo.repo, messaging.messaging, failingSettingsResolver());

      const result = await service.sendToUser("user-1", payload);

      assert.deepEqual(result, {
        devicesNotified: 0,
        retryableFailures: 0,
        outcome: NotificationSendOutcome.PushError,
      });
      assert.equal(messaging.calls.length, 0);
    }
  });

  it("answers turned_off for the retired session_message category without sending", async () => {
    const tokenRepo = createMockDeviceTokenRepo([
      { userId: "user-1", token: "token-a", platform: "ios", deviceId: DEVICE_A },
    ]);
    const messaging = createMockMessaging([{ success: true }]);
    const service = new NotificationService(tokenRepo.repo, messaging.messaging, createMockSettingsResolver({}));

    const result = await service.sendToUser("user-1", buildPayload(NotificationCategory.SessionMessage));

    assert.deepEqual(result, { devicesNotified: 0, retryableFailures: 0, outcome: NotificationSendOutcome.TurnedOff });
    assert.equal(messaging.calls.length, 0);
  });
});

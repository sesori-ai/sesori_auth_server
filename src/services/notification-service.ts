import { createHash } from "node:crypto";
import { safeErrorDetails } from "../lib/errors.js";
import type { Messaging, Message } from "firebase-admin/messaging";
import { DeviceTokenKind, NotificationPermission } from "../models/device.js";
import {
  NOTIFICATION_CATEGORY_TOGGLES,
  SETTINGS_REQUIRED_NOTIFICATION_CATEGORIES,
  type InboxPriority,
  NotificationCategory,
  NotificationEventType,
  NotificationSendOutcome,
  inboxThresholdAllows,
} from "../models/notification.js";
import { NOTIFICATION_SETTINGS_DEFAULTS, type NotificationSettings } from "../models/settings.js";
import type { DeviceToken } from "../models/documents.js";
import type { DeviceTokenRepository } from "../repositories/device-token-repo.js";

// Send errors meaning the address is gone for good, so its row is deleted.
// firebase-admin reports a dead FID as installation-id-not-registered, never
// as one of the registration-token codes.
const STALE_DEVICE_TOKEN_ERROR_CODES: ReadonlySet<string> = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
  "messaging/installation-id-not-registered",
]);

// Only an explicit FID row gets a `fid` message, so a row a previous version
// wrote without a kind during a rolling deploy still goes out as a token.
function messageTarget(deviceToken: DeviceToken): { fid: string } | { token: string } {
  if (deviceToken.kind === DeviceTokenKind.InstallationId) {
    return { fid: deviceToken.token };
  }

  return { token: deviceToken.token };
}

// A device whose app has not registered for this long most likely sits unused.
const INACTIVE_DEVICE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

function deliveryAllowedBySettings(params: { settings: NotificationSettings; payload: NotificationPayload }): boolean {
  const { settings, payload } = params;
  if (payload.category === NotificationCategory.SesoriInbox) {
    return inboxThresholdAllows({ threshold: settings.inboxThreshold, priority: payload.priority });
  }

  if (payload.category === NotificationCategory.SessionMessage) {
    return false;
  }

  return settings[NOTIFICATION_CATEGORY_TOGGLES[payload.category]];
}

// Called only with the rows FCM accepted. A denied permission is still sent
// to, because the stored state can be stale when the user flips it in OS
// settings without opening the app. `sent` needs one accepting device that is
// both not denied and seen recently; a denied fresh device plus a permitted
// stale one is inactive_devices.
function acceptedOutcome(params: { acceptedTokens: DeviceToken[]; now: Date }): NotificationSendOutcome {
  const { acceptedTokens, now } = params;
  const isDenied = (token: DeviceToken) => token.notificationPermission === NotificationPermission.Denied;
  if (acceptedTokens.every(isDenied)) {
    return NotificationSendOutcome.PermissionDenied;
  }

  const isRecent = (token: DeviceToken) => now.getTime() - token.updatedAt.getTime() <= INACTIVE_DEVICE_AFTER_MS;
  if (acceptedTokens.some((token) => !isDenied(token) && isRecent(token))) {
    return NotificationSendOutcome.Sent;
  }

  return NotificationSendOutcome.InactiveDevices;
}

export interface NotificationData {
  category: string;
  eventType?: string | null;
  sessionId?: string | null;
  projectId?: string | null;
  bridgeId?: string | null;
  taskId?: string | null;
  agentId?: string | null;
  inboxItemId?: string | null;
  inboxItemKind?: string | null;
  profileId?: string | null;
}

interface BaseNotificationPayload {
  title: string;
  body: string;
  collapseKey?: string | null;
  data?: NotificationData | null;
}

export interface InboxNotificationPayload extends BaseNotificationPayload {
  category: NotificationCategory.SesoriInbox;
  priority: InboxPriority;
}

export interface ConnectionStatusNotificationPayload extends BaseNotificationPayload {
  category: NotificationCategory.ConnectionStatus;
  excludedDeviceIds: ReadonlySet<string>;
  // Replaces the visible notification (Android tag, apns-collapse-id) per
  // bridge, while collapseKey stays shared: FCM stores at most four distinct
  // collapse keys per offline device and drops the rest arbitrarily.
  trayKey: string;
}

export interface OtherNotificationPayload extends BaseNotificationPayload {
  category: Exclude<NotificationCategory, NotificationCategory.ConnectionStatus | NotificationCategory.SesoriInbox>;
}

export type NotificationPayload =
  ConnectionStatusNotificationPayload | InboxNotificationPayload | OtherNotificationPayload;

export interface NotificationSettingsResolver {
  resolveNotificationsByDevice(userId: string): Promise<Map<string, NotificationSettings>>;
}

export interface NotificationDeliveryResult {
  devicesNotified: number;
  retryableFailures: number;
  outcome: NotificationSendOutcome;
}

export class NotificationService {
  readonly #deviceTokenRepo: DeviceTokenRepository;
  readonly #messaging: Messaging | null;
  readonly #settingsResolver: NotificationSettingsResolver;

  constructor(
    deviceTokenRepo: DeviceTokenRepository,
    messaging: Messaging | null,
    settingsResolver: NotificationSettingsResolver,
  ) {
    this.#deviceTokenRepo = deviceTokenRepo;
    this.#messaging = messaging;
    this.#settingsResolver = settingsResolver;
  }

  // A token with no deviceId predates per-device settings and an unreadable
  // preference is not proof of an opt-out, so both keep delivering. Only legacy
  // categories reach those cases with tokens: sendToUser drops tokens without a
  // deviceId for SETTINGS_REQUIRED_NOTIFICATION_CATEGORIES, and for those a
  // failed settings read sends nothing (null).
  async #selectOptedInTokens(
    userId: string,
    tokens: DeviceToken[],
    payload: NotificationPayload,
  ): Promise<DeviceToken[] | null> {
    // With no deviceId anywhere, the settings read cannot change the outcome.
    if (!tokens.some((deviceToken) => deviceToken.deviceId)) {
      return tokens;
    }

    let settingsByDevice: Map<string, NotificationSettings>;
    try {
      settingsByDevice = await this.#settingsResolver.resolveNotificationsByDevice(userId);
    } catch (error) {
      console.warn("Failed to read notification settings", {
        userId,
        category: payload.category,
        ...safeErrorDetails({ error }),
      });
      return SETTINGS_REQUIRED_NOTIFICATION_CATEGORIES.has(payload.category) ? null : tokens;
    }

    return tokens.filter((deviceToken) => {
      if (!deviceToken.deviceId) {
        return true;
      }

      const settings = settingsByDevice.get(deviceToken.deviceId) ?? NOTIFICATION_SETTINGS_DEFAULTS;
      return deliveryAllowedBySettings({ settings, payload });
    });
  }

  get isAvailable(): boolean {
    return this.#messaging !== null;
  }

  async sendToUser(
    userId: string,
    payload: NotificationPayload,
    abortSignal?: AbortSignal,
  ): Promise<NotificationDeliveryResult> {
    abortSignal?.throwIfAborted();
    // Retired category: older bridges still send it, and the answer says it is off.
    if (payload.category === NotificationCategory.SessionMessage) {
      return { devicesNotified: 0, retryableFailures: 0, outcome: NotificationSendOutcome.TurnedOff };
    }

    if (!this.#messaging) {
      return { devicesNotified: 0, retryableFailures: 0, outcome: NotificationSendOutcome.PushError };
    }

    const userTokens = await this.#deviceTokenRepo.findByUserId(userId);
    abortSignal?.throwIfAborted();
    // Settings-required categories reach only devices that send a deviceId
    // (see AGENTS.md); a token without one cannot be matched to the device's
    // settings, so for these categories it is not a device at all.
    const tokens = SETTINGS_REQUIRED_NOTIFICATION_CATEGORIES.has(payload.category)
      ? userTokens.filter((deviceToken) => deviceToken.deviceId)
      : userTokens;
    if (tokens.length === 0) {
      return { devicesNotified: 0, retryableFailures: 0, outcome: NotificationSendOutcome.NoDevice };
    }

    const optedInTokens = await this.#selectOptedInTokens(userId, tokens, payload);
    abortSignal?.throwIfAborted();
    if (optedInTokens === null) {
      return { devicesNotified: 0, retryableFailures: 0, outcome: NotificationSendOutcome.PushError };
    }

    // Observations may arrive during either lookup. Read their live exclusion
    // set after the final await before submitting messages to FCM.
    const deliverableTokens =
      payload.category === NotificationCategory.ConnectionStatus
        ? optedInTokens.filter((token) => !token.deviceId || !payload.excludedDeviceIds.has(token.deviceId))
        : optedInTokens;
    if (deliverableTokens.length === 0) {
      return { devicesNotified: 0, retryableFailures: 0, outcome: NotificationSendOutcome.TurnedOff };
    }

    // FCM data must be a flat Record<string, string>. Flatten NotificationData and filter nulls.
    // The enum-validated top-level category is the only outbound category.
    // data.category is a free string, so honouring it would emit a category the
    // device opted out of — or a server-only one — after filtering already ran.
    const flatData: Record<string, string> = { category: payload.category };
    if (payload.data) {
      if (payload.data.eventType) {
        flatData["eventType"] = payload.data.eventType;
      }
      if (payload.data.sessionId) {
        flatData["sessionId"] = payload.data.sessionId;
      }
      if (payload.data.projectId) {
        flatData["projectId"] = payload.data.projectId;
      }
      if (payload.data.bridgeId) {
        flatData["bridgeId"] = payload.data.bridgeId;
      }
      if (payload.data.taskId) {
        flatData["taskId"] = payload.data.taskId;
      }
      if (payload.data.agentId) {
        flatData["agentId"] = payload.data.agentId;
      }
      if (payload.data.inboxItemId) {
        flatData["inboxItemId"] = payload.data.inboxItemId;
      }
      if (payload.data.inboxItemKind) {
        flatData["inboxItemKind"] = payload.data.inboxItemKind;
      }
      if (payload.data.profileId) {
        flatData["profileId"] = payload.data.profileId;
      }
    }

    const trayKey = payload.category === NotificationCategory.ConnectionStatus ? payload.trayKey : payload.collapseKey;
    const messages: Message[] = deliverableTokens.map((t) => ({
      ...messageTarget(t),
      notification: { title: payload.title, body: payload.body },
      data: flatData,
      android: {
        collapseKey: payload.collapseKey ?? undefined,
        // Android ignores collapseKey for already-displayed notification messages;
        // the tag is what replaces/dismisses the visible notification per session.
        notification: { channelId: payload.category, tag: trayKey || undefined },
      },
      apns: {
        headers: trayKey ? { "apns-collapse-id": trayKey } : undefined,
      },
    }));

    const response = await this.#messaging.sendEach(messages);
    abortSignal?.throwIfAborted();

    const staleTokens: string[] = [];
    const acceptedTokens: DeviceToken[] = [];
    let retryableFailures = 0;
    response.responses.forEach((r, i) => {
      if (r.success) {
        acceptedTokens.push(deliverableTokens[i]);
        return;
      }

      const code = r.error?.code;
      if (code !== undefined && STALE_DEVICE_TOKEN_ERROR_CODES.has(code)) {
        staleTokens.push(deliverableTokens[i].token);
        return;
      }

      retryableFailures += 1;
      const tokenFingerprint = createHash("sha256").update(deliverableTokens[i].token).digest("hex").slice(0, 12);
      console.warn("Non-token FCM error while sending push notification", { userId, tokenFingerprint, code });
    });

    if (staleTokens.length > 0) {
      await this.#deviceTokenRepo.deleteByTokens(staleTokens);
      abortSignal?.throwIfAborted();
    }

    const outcome =
      acceptedTokens.length > 0
        ? acceptedOutcome({ acceptedTokens, now: new Date() })
        : staleTokens.length === tokens.length
          ? NotificationSendOutcome.NoDevice
          : NotificationSendOutcome.PushError;
    return { devicesNotified: response.successCount, retryableFailures, outcome };
  }

  // Asks the user's devices to remove a notification that was dealt with
  // elsewhere. The push is silent (no title or body) and nothing is stored.
  // collapseKey names exactly one announcement, so a late dismissal never
  // removes a newer notification about the same item. It does not recall a
  // notification still queued for an offline Android device: that one can show
  // up after the dismissal, until the app clears it when the Inbox next loads.
  // Only the settings-required categories are ever taken back, so a token
  // without a deviceId, which never receives those, is left out. Settings don't
  // filter: a device may have shown the notification before it was muted.
  async dismissForUser(args: { userId: string; collapseKey: string }): Promise<void> {
    const { userId, collapseKey } = args;
    if (!this.#messaging) {
      return;
    }

    const tokens = (await this.#deviceTokenRepo.findByUserId(userId)).filter((deviceToken) => deviceToken.deviceId);
    if (tokens.length === 0) {
      return;
    }

    const messages: Message[] = tokens.map((deviceToken) => ({
      ...messageTarget(deviceToken),
      data: {
        category: NotificationCategory.SesoriInbox,
        eventType: NotificationEventType.NotificationDismissed,
        collapseKey,
      },
      // What APNs requires of a push that only wakes the app.
      apns: {
        headers: { "apns-push-type": "background", "apns-priority": "5" },
        payload: { aps: { contentAvailable: true } },
      },
    }));

    const response = await this.#messaging.sendEach(messages);
    if (response.failureCount > 0) {
      const codes = response.responses.filter((r) => !r.success).map((r) => r.error?.code);
      console.warn("FCM error while dismissing a notification", { userId, codes });
    }
  }
}

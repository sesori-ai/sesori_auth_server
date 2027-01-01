import { z } from "zod";
import {
  BridgeConnectionNotificationPolicy,
  BridgeKind,
  BridgePlatform,
  BridgeStatus,
  BridgeStatusEvent,
  bridgeHostKeySchema,
  bridgeKindSchema,
  bridgeIdSchema,
  bridgePlatformSchema,
} from "./bridge.js";
import { DeviceTokenKind, devicePlatformSchema, notificationPermissionSchema } from "./device.js";
import {
  CLIENT_SENDABLE_NOTIFICATION_CATEGORIES,
  InboxPriority,
  NotificationCategory,
  NotificationSendOutcome,
} from "./notification.js";
import { deviceIdSchema } from "./settings.js";
import type { AccountStatus } from "../types/account.js";
import {
  productAnalyticsExpectedRevisionSchema,
  productAnalyticsOperationIdSchema,
  productAnalyticsPreferenceAgeSchema,
  productAnalyticsPreferenceRevisionSchema,
  productAnalyticsPreferenceSchema,
  productAnalyticsUserKeySchema,
} from "../types/product-analytics.js";

export { BridgePlatform, bridgeIdSchema, bridgePlatformSchema };

export type OAuthInitQuery = {
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: "S256";
};

export type OAuthCallbackBody = {
  code: string;
  codeVerifier: string;
  state: string;
  redirectUri: string;
};

export type PasswordLoginBody = {
  email: string;
  password: string;
};

export type AppleNativeBody = {
  idToken: string;
  nonce?: string;
};

export type RefreshBody = {
  refreshToken: string;
};

export type UserProfile = {
  id: string;
  provider: string;
  providerUserId: string;
  providerUsername: string | null;
  // The account's own address, or null when the provider never shared one
  // (for example a GitHub account with a private email). Released clients
  // ignore the extra key.
  email: string | null;
};

export type OAuthInitReply = {
  authUrl: string;
  state: string;
};

export enum OAuthClientType {
  Bridge = "bridge",
  App = "app",
  BridgeMacOS = "bridge_macos",
  BridgeWindows = "bridge_windows",
  BridgeLinux = "bridge_linux",
  AppIOS = "app_ios",
  AppAndroid = "app_android",
  AppMacOS = "app_macos",
  AppWindows = "app_windows",
  AppLinux = "app_linux",
}

export const oauthClientTypeSchema = z.enum(OAuthClientType);

/**
 * Human-readable device descriptor the client may send at init so the
 * confirmation interstitial can show *which* device is asking to sign in.
 *
 * SECURITY: every field here is client-supplied and therefore UNTRUSTED. It is
 * a recognition aid for the user, NOT an anti-phishing guarantee — an attacker
 * initiating the flow can set `name` to anything. The trustworthy signal on the
 * confirmation page remains the enum-bounded `clientType` (device type + OS
 * family). All values are length-bounded here and HTML-escaped at render time.
 *
 * Type + OS family are derived from `clientType` (e.g. `bridge_macos`), so this
 * object only adds the human name plus optional version specifics.
 */
export const deviceInfoSchema = z.object({
  name: z.string().trim().min(1).max(120),
  // Cosmetic version fields: tolerate empty strings / null (auto-generated
  // client serializers often emit those instead of omitting the key). Falsy
  // values are simply skipped at render time, so they never reach the page.
  osVersion: z.string().trim().max(40).nullish(),
  appVersion: z.string().trim().max(40).nullish(),
});
export type DeviceInfo = z.infer<typeof deviceInfoSchema>;

export const oauthInitBodySchema = z.object({
  clientType: z
    .string()
    .min(1)
    .transform((value) =>
      value
        .trim()
        .toLowerCase()
        .replace(/[-\s]+/g, "_"),
    )
    .pipe(oauthClientTypeSchema),
  // Optional for backwards compatibility: older clients omit it and fall back
  // to the generic confirmation message.
  device: deviceInfoSchema.optional(),
});
export type OAuthInitBody = z.infer<typeof oauthInitBodySchema>;

export const oauthPendingInitBodySchema = oauthInitBodySchema;
export type OAuthPendingInitBody = OAuthInitBody;

export type OAuthPendingInitReply = {
  authUrl: string;
  state: string;
  userCode: string;
  expiresIn: number;
};

export type AuthSessionStatusPendingReply = {
  status: "pending";
};

export type AuthSessionStatusCompleteReply = {
  status: "complete";
  accessToken: string;
  refreshToken: string;
  user: UserProfile;
  accountStatus: AccountStatus;
};

export type AuthSessionStatusDeniedReply = {
  status: "denied";
};

export type AuthSessionStatusExpiredReply = {
  status: "expired";
};

export type AuthSessionStatusErrorReply = {
  status: "error";
  message: string;
};

export type AuthSessionStatusReply =
  | AuthSessionStatusPendingReply
  | AuthSessionStatusCompleteReply
  | AuthSessionStatusDeniedReply
  | AuthSessionStatusExpiredReply
  | AuthSessionStatusErrorReply;

export type AuthTokensReply = {
  accessToken: string;
  refreshToken: string;
  user: UserProfile;
};

export type AuthLoginReply = AuthTokensReply & {
  accountStatus: AccountStatus;
};

export type DesktopLinkEmailReply = {
  /** The account address the link was sent to, for the app's confirmation. */
  email: string;
};

export type MeReply = {
  user: UserProfile;
  bridges: BridgeSummary[];
};

export type SuccessReply = {
  success: true;
};

export const productAnalyticsPreferenceReplySchema = z
  .object({
    preference: productAnalyticsPreferenceSchema,
    revision: productAnalyticsPreferenceRevisionSchema,
    userKey: productAnalyticsUserKeySchema,
  })
  .strict();
export type ProductAnalyticsPreferenceReply = z.infer<typeof productAnalyticsPreferenceReplySchema>;

export const currentProductAnalyticsPreferenceReplySchema = productAnalyticsPreferenceReplySchema.extend({
  preferenceAge: productAnalyticsPreferenceAgeSchema,
});
export type CurrentProductAnalyticsPreferenceReply = z.infer<typeof currentProductAnalyticsPreferenceReplySchema>;

export const updateProductAnalyticsPreferenceBodySchema = z
  .object({
    preference: productAnalyticsPreferenceSchema,
    expectedRevision: productAnalyticsExpectedRevisionSchema,
    operationId: productAnalyticsOperationIdSchema,
  })
  .strict();
export type UpdateProductAnalyticsPreferenceBody = z.infer<typeof updateProductAnalyticsPreferenceBodySchema>;

export const productAnalyticsPreferenceConflictReplySchema = productAnalyticsPreferenceReplySchema
  .extend({
    error: z.literal("conflict"),
  })
  .strict();
export type ProductAnalyticsPreferenceConflictReply = z.infer<typeof productAnalyticsPreferenceConflictReplySchema>;

export type HealthReply = {
  status: "ok";
};

export type VersionReply = {
  commit: string;
  builtAt: string | null;
};

export type TranscribeReply = {
  text: string;
  dailySecondsRemaining: number;
};

export type GlossaryListReply = {
  words: string[];
};

export type GlossaryAddReply = {
  added: string[];
};

export type GlossaryRemoveReply = {
  removed: number;
};

export const registerTokenBodySchema = z
  .object({
    // Exactly one of `token` or `fid`. Released apps send an FCM registration
    // token; apps on firebase_messaging register()/onRegistered send their
    // Firebase Installation ID instead.
    token: z.string().min(1).optional(),
    fid: z.string().min(1).optional(),
    platform: devicePlatformSchema,
    // Optional during rollout: clients that predate per-device notification
    // settings keep registering without it and stay unfiltered.
    deviceId: deviceIdSchema.optional(),
    // The app's OS notification permission. Optional: apps before
    // notifications-rework never send it, and absent is stored as unknown.
    notificationPermission: notificationPermissionSchema.optional(),
  })
  .transform((body, ctx) => {
    const { token, fid, platform, deviceId, notificationPermission } = body;
    if (token !== undefined && fid === undefined) {
      return { kind: DeviceTokenKind.RegistrationToken, token, platform, deviceId, notificationPermission };
    }

    if (fid !== undefined && token === undefined) {
      return { kind: DeviceTokenKind.InstallationId, token: fid, platform, deviceId, notificationPermission };
    }

    ctx.addIssue({ code: "custom", message: "Provide exactly one of token or fid" });
    return z.NEVER;
  });
export type RegisterTokenBody = z.input<typeof registerTokenBodySchema>;

export const unregisterFidParamsSchema = z.object({
  fid: z.string().min(1),
});
export type UnregisterFidParams = z.infer<typeof unregisterFidParamsSchema>;

export const appClientStatusQuerySchema = z
  .object({
    wait: z.literal("true").optional(),
  })
  .strict();
export type AppClientStatusQuery = z.infer<typeof appClientStatusQuerySchema>;

export const appClientStatusReplySchema = z
  .object({
    registered: z.boolean(),
  })
  .strict();
export type AppClientStatusReply = z.infer<typeof appClientStatusReplySchema>;

export const notificationDataSchema = z.object({
  category: z.string(),
  eventType: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  projectId: z.string().nullable().optional(),
  // The computer the session runs on, so tapping the push opens that computer.
  bridgeId: bridgeIdSchema.nullable().optional(),
  // The scheduled task a push is about, so tapping it opens that task.
  taskId: z.string().nullable().optional(),
  // The agent that sent an agent notification, so tapping it opens that
  // agent's page. Absent when Sesori itself sent it.
  agentId: z.string().nullable().optional(),
  // The question page or To-do a push is about, so tapping it opens that item,
  // and the Sesori profile it belongs to. The kind passes through as sent, so
  // a new kind of item needs no change here.
  inboxItemId: z.string().nullable().optional(),
  inboxItemKind: z.string().nullable().optional(),
  profileId: z.string().nullable().optional(),
});

const sendNotificationBaseSchema = z.object({
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(500),
  collapseKey: z.string().nullable(),
  data: notificationDataSchema.nullable().optional(),
});

// `priority` is a validated top-level field, never read from the free-string
// `data`: it is required for sesori_inbox, which filters on it, and rejected
// for every other category unless null.
export const sendNotificationBodySchema = z.discriminatedUnion("category", [
  sendNotificationBaseSchema.extend({
    category: z.literal(NotificationCategory.SesoriInbox),
    priority: z.enum(InboxPriority),
  }),
  sendNotificationBaseSchema.extend({
    category: z.enum(
      CLIENT_SENDABLE_NOTIFICATION_CATEGORIES.filter(
        (category): category is Exclude<typeof category, NotificationCategory.SesoriInbox> =>
          category !== NotificationCategory.SesoriInbox,
      ),
    ),
    // Null as well as absent, since a Dart client may serialize unset fields as null.
    priority: z.null().optional(),
  }),
]);
export type SendNotificationBody = z.infer<typeof sendNotificationBodySchema>;

// The collapseKey the notification was sent with. The bridge makes it unique per
// announcement: announcing the same item again uses a new key, so this names
// exactly that announcement, while inboxItemId names the item. APNs allows at
// most 64 bytes.
export const dismissNotificationBodySchema = z.strictObject({
  collapseKey: z.string().min(1).max(64),
});
export type DismissNotificationBody = z.infer<typeof dismissNotificationBodySchema>;

// `ok` and `devicesNotified` predate `outcome`; older bridges ignore the body.
export const sendNotificationReplySchema = z.strictObject({
  ok: z.literal(true),
  devicesNotified: z.number().int().nonnegative(),
  outcome: z.enum(NotificationSendOutcome),
});
export type SendNotificationReply = z.infer<typeof sendNotificationReplySchema>;

const bridgeStatusBaseSchema = z.object({
  userId: z.string().min(1),
  bridgeId: bridgeIdSchema,
  timestamp: z.string(),
});
const connectionIdSchema = z.string().regex(/^[0-9a-f]{32}$/);
export const bridgeStatusBodySchema = z.union([
  bridgeStatusBaseSchema.extend({
    event: z.undefined().optional(),
    status: z.enum(["connected", "disconnected"]),
    notificationPolicy: z.enum(BridgeConnectionNotificationPolicy).optional(),
    connectionId: connectionIdSchema.optional(),
  }),
  bridgeStatusBaseSchema.extend({
    event: z.literal(BridgeStatusEvent.NotificationPolicy),
    status: z.literal("connected"),
    notificationPolicy: z.enum(BridgeConnectionNotificationPolicy),
    connectionId: connectionIdSchema,
  }),
  bridgeStatusBaseSchema.extend({
    event: z.literal(BridgeStatusEvent.ConnectionObserved),
    status: z.literal("connected"),
    connectionId: connectionIdSchema,
    deviceId: deviceIdSchema,
  }),
]);
export type BridgeStatusBody = z.infer<typeof bridgeStatusBodySchema>;

export type BridgeSummary = {
  id: string;
  /** The nickname when one is set, otherwise the registered hostname. */
  name: string;
  hostname: string;
  addedAt: string;
  lastSeenAt: string | null;
  platform: BridgePlatform;
  status: BridgeStatus;
  /** How the bridge was installed; null when the bridge has never reported a kind. */
  kind: BridgeKind | null;
  /** The bridge's Ed25519 identity key (canonical base64); null until the bridge registers one. */
  identityKey: string | null;
  /**
   * True only for a record created before the key directory that has no identity key: apps may accept the
   * unsigned legacy handshake from it. Once false it never becomes true again.
   */
  legacyHandshakeAllowed: boolean;
};

// bridgeId is optional: when it identifies a non-revoked bridge owned by the
// caller the registration is idempotent (updates name/platform, 200).
// Otherwise a non-null hostKey reuses the caller's non-revoked bridge with the
// same key (200); failing both, a new bridge is minted server-side (201).
export const registerBridgeBodySchema = z.object({
  name: z.string().min(1).max(120),
  platform: bridgePlatformSchema,
  bridgeId: bridgeIdSchema.optional(),
  hostKey: bridgeHostKeySchema.nullable().optional(),
  kind: bridgeKindSchema.optional(),
});
export type RegisterBridgeBody = z.infer<typeof registerBridgeBodySchema>;

export type BridgesListReply = {
  bridges: BridgeSummary[];
};

// A null or blank nickname clears it, so the bridge shows its hostname again.
export const renameBridgeBodySchema = z.object({
  nickname: z
    .string()
    .trim()
    .max(120)
    .nullable()
    .transform((nickname) => nickname || null),
});

export const bridgeIdPathParamSchema = bridgeIdSchema;
export type BridgeIdPathParam = z.infer<typeof bridgeIdPathParamSchema>;

export const generateMetadataBodySchema = z.object({
  firstMessage: z.string().min(1).max(500),
  // Attributes the first session to a computer. Absent from older bridges. A
  // malformed id is dropped so analytics can never fail title generation.
  bridgeId: bridgeIdSchema.optional().catch(undefined),
});
export type GenerateMetadataBody = z.infer<typeof generateMetadataBodySchema>;

export const generateMetadataReplySchema = z.object({
  title: z.string(),
  branchName: z.string(),
  worktreeName: z.string(),
});
export type GenerateMetadataReply = z.infer<typeof generateMetadataReplySchema>;

export const recordFirstSessionBodySchema = z.object({
  // Attributes the first session to a computer. Absent or null before the bridge has registered. A malformed id
  // is dropped so the account's milestone is still recorded.
  bridgeId: bridgeIdSchema.nullish().catch(undefined),
});
export type RecordFirstSessionBody = z.infer<typeof recordFirstSessionBodySchema>;

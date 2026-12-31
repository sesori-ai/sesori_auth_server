import { ObjectId } from "mongodb";
import { z } from "zod";
import { AccountStatus } from "../types/account.js";
import { OAuthProviderName } from "../types/oauth.js";
import { AccountDeletionStage } from "./account-deletion.js";
import {
  bridgeHostKeySchema,
  bridgeIdSchema,
  bridgeKindSchema,
  bridgePlatformSchema,
  bridgeStatusSchema,
} from "./bridge.js";
import { ed25519PublicKeySchema } from "./key-directory.js";
import { devicePlatformSchema, deviceTokenKindSchema, notificationPermissionSchema } from "./device.js";
import { FeedbackIssue, FeedbackSource, feedbackPlatformSchema } from "./feedback.js";
import { IssueReportSource, issueReportVersionsSchema } from "./issue-report.js";
import { ServerFailureErrorType } from "./server-failure.js";
import { SignInOrigin, SignInStep } from "./sign-in-step.js";
import { deviceIdSchema, storedNotificationSettingsSchema } from "./settings.js";
import {
  ProductAnalyticsEventName,
  ProductAnalyticsEventPlatform,
  productAnalyticsDeletionRequestIdSchema,
  productAnalyticsOperationIdSchema,
  productAnalyticsPreferenceRevisionSchema,
  productAnalyticsPreferenceSchema,
  productAnalyticsUserKeySchema,
} from "../types/product-analytics.js";
import {
  OptionalEmailReminderKind,
  OptionalEmailSendBlockReason,
  OptionalEmailSendDeferralReason,
  OptionalEmailSendStatus,
  OptionalEmailSuppressionReason,
} from "../types/optional-email.js";

const utcCalendarDateSchema = z.string().refine(
  (value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return false;
    }
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  },
  { message: "must be a valid UTC calendar date" },
);

export const userSchema = z.object({
  _id: z.instanceof(ObjectId),
  tokenVersion: z.number(),
  createdAt: z.date(),
  updatedAt: z.date(),
  productAnalyticsPreference: productAnalyticsPreferenceSchema,
  productAnalyticsPreferenceUpdatedAt: z.date(),
  productAnalyticsPreferenceRevision: productAnalyticsPreferenceRevisionSchema,
  productAnalyticsPreferenceLastOperationId: productAnalyticsOperationIdSchema.nullable(),
  // Absence is meaningful: only the privacy-deletion flow creates this
  // permanent export-suppression tombstone, so it has no migration default.
  productAnalyticsExportSuppressedAt: z.date().nullable().optional(),
  // Per-account override of LEGACY_CLIENTS_REFUSED_DEFAULT. No endpoint writes
  // it; operators set it, for example to test the refusal path on a dev account.
  legacyClientsRefused: z.boolean().optional(),
});

export type User = z.infer<typeof userSchema>;

export const oauthAccountSchema = z.object({
  _id: z.instanceof(ObjectId),
  userId: z.instanceof(ObjectId),
  provider: z.string(),
  providerUserId: z.string(),
  providerUsername: z.string().nullable(),
  email: z.string().nullable().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type OAuthAccount = z.infer<typeof oauthAccountSchema>;

export const passwordAccountSchema = z.object({
  _id: z.instanceof(ObjectId),
  userId: z.instanceof(ObjectId),
  email: z.string().trim().toLowerCase(),
  passwordHash: z.string(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type PasswordAccount = z.infer<typeof passwordAccountSchema>;

export const passwordAccountInputSchema = passwordAccountSchema.omit({
  _id: true,
  createdAt: true,
  updatedAt: true,
});

export type PasswordAccountInput = z.infer<typeof passwordAccountInputSchema>;

export const dailyUsageSchema = z.object({
  _id: z.instanceof(ObjectId),
  userId: z.instanceof(ObjectId),
  date: z.string(),
  transcriptionSeconds: z.number(),
  metadataRequestCount: z.number().optional(),
  desktopLinkEmailCount: z.number().optional(),
  voiceSummaryRequestCount: z.number().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type DailyUsage = z.infer<typeof dailyUsageSchema>;

export const deviceTokenSchema = z.object({
  _id: z.instanceof(ObjectId),
  userId: z.instanceof(ObjectId),
  // The address FCM delivers to: a registration token or a Firebase
  // Installation ID, as `kind` says. Unique across both kinds.
  token: z.string(),
  // Rows from before FID support are backfilled to `token` at startup.
  kind: deviceTokenKindSchema,
  platform: devicePlatformSchema,
  // Joins a push token to its settingsConfiguration document. Null for tokens
  // registered before clients started sending it; those deliver unfiltered.
  deviceId: deviceIdSchema.nullable().optional(),
  // OS notification permission from the latest registration. Absent on rows
  // written before apps reported it, which reads as unknown.
  notificationPermission: notificationPermissionSchema.optional(),
  createdAt: z.date(),
  // Stamped on every registration, which apps send at least once per launch,
  // so it doubles as the device's last-seen time.
  updatedAt: z.date(),
});

export type DeviceToken = z.infer<typeof deviceTokenSchema>;

export const bridgeSchema = z.object({
  _id: z.instanceof(ObjectId),
  bridgeId: bridgeIdSchema,
  userId: z.instanceof(ObjectId),
  name: z.string().min(1).max(120),
  // User-chosen display name, stored trimmed. Absent until the user renames
  // the bridge and removed when they clear it; registration never touches it.
  nickname: z.string().trim().min(1).max(120).optional(),
  platform: bridgePlatformSchema,
  status: bridgeStatusSchema,
  // Absent until a bridge that sends one registers; never stored as null.
  hostKey: bridgeHostKeySchema.optional(),
  // The latest registration's install kind. Absent until a bridge that sends
  // one registers; analytics reads the absence as "not reported yet".
  kind: bridgeKindSchema.optional(),
  // First session metadata requested through this bridge. Absent until then.
  // Not backfilled: a bridge that predates this field gets its first session
  // after the rollout here, which may not be the computer's real first session.
  // Per-computer counterpart of the account-wide activationStates.firstSessionAt.
  firstSessionAt: z.date().optional(),
  // The bridge's Ed25519 identity key, written only through the refresh-token
  // endpoint. Absent until set; registration never touches it and nothing
  // clears it, so legacyHandshakeAllowed only ever goes from true to false.
  identityKey: ed25519PublicKeySchema.optional(),
  // Set on every record created since the key directory shipped, absent on
  // older ones. Only a record without it and without identityKey may still use
  // the unsigned legacy handshake, so a record an access-token holder creates
  // (or one that replaces a revoked bridge) is never legacy.
  identityKeyRequired: z.literal(true).optional(),
  addedAt: z.date(),
  lastSeenAt: z.date().nullable(),
  lastSeenIp: z.string().nullable().optional(),
  revokedAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type Bridge = z.infer<typeof bridgeSchema>;

// One enrolled app-install Ed25519 public key. Unique per { userId, publicKey }.
export const deviceKeySchema = z.object({
  _id: z.instanceof(ObjectId),
  userId: z.instanceof(ObjectId),
  publicKey: ed25519PublicKeySchema,
  createdAt: z.date(),
});

export type DeviceKey = z.infer<typeof deviceKeySchema>;

/**
 * One activation-funnel document per user. Do not conflate these categories:
 * milestones are real event times; reminder baselines are campaign start times
 * that may diverge after backfill; sent markers independently suppress each
 * reminder; backfilledAt records enrollment by the backfill script.
 * See .plans/activation-reminders/CONSIDERATIONS.md, "Timestamp Semantics".
 */
export const activationStateSchema = z.object({
  _id: z.instanceof(ObjectId),
  userId: z.instanceof(ObjectId),
  mobileSetupAt: z.date().nullable(),
  bridgeSetupAt: z.date().nullable(),
  firstSessionAt: z.date().nullable(),
  bridgeReminderBaseAt: z.date().nullable(),
  sessionReminderBaseAt: z.date().nullable(),
  bridgeReminder1SentAt: z.date().nullable(),
  bridgeReminder2SentAt: z.date().nullable(),
  sessionReminderSentAt: z.date().nullable(),
  backfilledAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type ActivationState = z.infer<typeof activationStateSchema>;

// One document per (userId, deviceId). `notifications` is stored sparse — only
// the toggles the device has explicitly set — and defaults are applied on read
// (see resolveNotificationSettings), so records survive registry changes.
export const settingsConfigurationSchema = z.object({
  _id: z.instanceof(ObjectId),
  userId: z.instanceof(ObjectId),
  deviceId: deviceIdSchema,
  notifications: storedNotificationSettingsSchema,
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type SettingsConfiguration = z.infer<typeof settingsConfigurationSchema>;

// One document per submission. `message` is absent when the user wrote
// nothing; it may hold pasted code or secrets, so it is never logged and it is
// deleted with the account.
export const feedbackSchema = z.object({
  _id: z.instanceof(ObjectId),
  userId: z.instanceof(ObjectId),
  issues: z.array(z.enum(FeedbackIssue)),
  message: z.string().optional(),
  source: z.enum(FeedbackSource),
  platform: feedbackPlatformSchema,
  appVersion: z.string(),
  createdAt: z.date(),
});

export type Feedback = z.infer<typeof feedbackSchema>;

// One counter per day, route, status and error type. These are the only fields
// the user agreed to store: never add an account, address, message or time.
export const serverFailureSchema = z.object({
  _id: z.uuid(),
  day: z.date(), // UTC midnight
  route: z.string(), // method and route template, never the request URL
  status: z.number().int(),
  errorType: z.enum(ServerFailureErrorType),
  count: z.number().int(),
});

export type ServerFailure = z.infer<typeof serverFailureSchema>;

// One counter per day, step, provider, origin and new or existing account. Never add an account, address, device or time.
export const signInStepDocumentSchema = z.object({
  _id: z.uuid(),
  day: z.date(), // UTC midnight
  step: z.enum(SignInStep),
  provider: z.enum(OAuthProviderName),
  origin: z.enum(SignInOrigin),
  account: z.enum(AccountStatus), // whether the sign-in created it
  count: z.number().int(),
});

export type SignInStepDocument = z.infer<typeof signInStepDocumentSchema>;

// One document per accepted issue report. The description and excerpt may hold
// pasted code or secrets, so they are never logged and are deleted with the
// account. `githubIssueNumber` is null until the report is mirrored to the
// private triage repo. `mirrorClaimedUntil` is the mirror lease shared by the
// inline attempt and the startup sweep, so two instances never open the same
// issue; an expired lease on an unmirrored report is free to take.
export const issueReportSchema = z.object({
  _id: z.instanceof(ObjectId),
  userId: z.instanceof(ObjectId),
  submissionId: z.string(),
  title: z.string(),
  description: z.string(),
  source: z.enum(IssueReportSource),
  platform: devicePlatformSchema,
  contactAllowed: z.boolean(),
  contactEmail: z.string().optional(),
  versions: issueReportVersionsSchema.optional(),
  excerpt: z.string().optional(),
  createdAt: z.date(),
  githubIssueNumber: z.number().int().nullable(),
  mirrorClaimedUntil: z.date(),
});

export type IssueReport = z.infer<typeof issueReportSchema>;

// One accepted desktop product event, held until the daily export copies it.
// `userKey` is a server-derived HMAC and is treated as personal data.
export const productAnalyticsEventSchema = z.object({
  _id: z.instanceof(ObjectId),
  userKey: productAnalyticsUserKeySchema,
  eventName: z.enum(ProductAnalyticsEventName),
  occurredAtMicros: z.number().int().positive(),
  receivedAt: z.date(),
  schemaVersion: z.literal(1),
  platform: z.enum(ProductAnalyticsEventPlatform),
  appVersion: z.string(),
  params: z.record(z.string(), z.string()),
});

export type ProductAnalyticsEvent = z.infer<typeof productAnalyticsEventSchema>;

/**
 * Optional setup/reactivation mail only. This state must never gate password,
 * security, deletion, or other essential account messages.
 */
export const optionalEmailPreferenceSchema = z.object({
  _id: z.instanceof(ObjectId),
  userId: z.instanceof(ObjectId),
  unsubscribedAt: z.date().optional(),
  suppressedAt: z.date().optional(),
  suppressionReason: z.nativeEnum(OptionalEmailSuppressionReason).optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type OptionalEmailPreference = z.infer<typeof optionalEmailPreferenceSchema>;

export const optionalEmailWebhookEventSchema = z.object({
  _id: z.instanceof(ObjectId),
  eventId: z.string().min(1).max(256),
  eventType: z.string().min(1).max(128),
  processedAt: z.date(),
});

export type OptionalEmailWebhookEvent = z.infer<typeof optionalEmailWebhookEventSchema>;

export const optionalEmailSendSchema = z.object({
  _id: z.instanceof(ObjectId),
  sendKey: z.string().min(1).max(256),
  userId: z.instanceof(ObjectId),
  campaignId: z.string().min(1).max(64),
  reminderKind: z.nativeEnum(OptionalEmailReminderKind),
  status: z.nativeEnum(OptionalEmailSendStatus),
  activeLeaseId: z.instanceof(ObjectId).optional(),
  attemptCount: z.number().int().nonnegative(),
  firstProviderAttemptAt: z.date().optional(),
  lastProviderAttemptAt: z.date().optional(),
  providerEmailId: z.string().min(1).max(256).optional(),
  acceptedAt: z.date().optional(),
  lastFailureCode: z.string().min(1).max(64).optional(),
  lastBlockReason: z.nativeEnum(OptionalEmailSendBlockReason).optional(),
  lastDeferralReason: z.nativeEnum(OptionalEmailSendDeferralReason).optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type OptionalEmailSend = z.infer<typeof optionalEmailSendSchema>;

export const optionalEmailDailyQuotaSchema = z.object({
  _id: utcCalendarDateSchema,
  used: z.number().int().nonnegative(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type OptionalEmailDailyQuota = z.infer<typeof optionalEmailDailyQuotaSchema>;

/**
 * One requested account deletion. It outlives the account, so it holds the keys to the copies outside the database.
 * `userId` and every key are removed when all parts are done; the request id, dates and stage stay.
 */
export const accountDeletionSchema = z.object({
  _id: z.instanceof(ObjectId),
  requestId: productAnalyticsDeletionRequestIdSchema,
  stage: z.enum(AccountDeletionStage),
  /** When the server may work on the current stage. */
  dueAt: z.date(),
  /** Another worker leaves the record alone until then. */
  claimedUntil: z.date(),
  requestedAt: z.date(),
  githubCopiesDeletedAt: z.date().nullable(),
  statisticsDeletedAt: z.date().nullable(),
  closedAt: z.date().nullable(),
  userId: z.instanceof(ObjectId).optional(),
  userKey: productAnalyticsUserKeySchema.optional(),
  legacyFirebaseUserId: productAnalyticsUserKeySchema.optional(),
  issueReports: z.array(z.object({ reportId: z.string(), githubIssueNumber: z.number().int().nullable() })).optional(),
  resendEmailIds: z.array(z.string()).optional(),
  /** Push installation ids Firebase has not confirmed as deleted yet. */
  pushInstallationIds: z.array(z.string()).optional(),
  /** Firebase confirmed one of the ids, so "not found" for another one means it is gone. */
  pushDeletionConfirmed: z.boolean().optional(),
});

export type AccountDeletion = z.infer<typeof accountDeletionSchema>;

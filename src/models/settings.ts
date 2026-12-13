import { z } from "zod";

// The lowest Sesori question-page / To-do priority that still notifies a
// device. The server stores the full set; an app may offer only some of them.
export enum InboxThreshold {
  Off = "off",
  Urgent = "urgent",
  High = "high",
  Normal = "normal",
  All = "all",
}

// Full notification-settings shape: every known setting, all required. This is
// the resolved contract GET returns and the source for the strict API patch
// schema. Toggle keys mirror the client's NotificationCategory enum (aiInteraction, …).
export const notificationSettingsSchema = z.strictObject({
  aiInteraction: z.boolean(),
  connectionStatus: z.boolean(),
  systemUpdate: z.boolean(),
  agentRequested: z.boolean(),
  agentUrgent: z.boolean(),
  inboxThreshold: z.enum(InboxThreshold),
});
export type NotificationSettings = z.infer<typeof notificationSettingsSchema>;
export type NotificationSettingKey = keyof NotificationSettings;
// The on/off settings, which is every setting except inboxThreshold.
export type NotificationToggleKey = Exclude<NotificationSettingKey, "inboxThreshold">;

// Server owns every default. The client treats an absent toggle as enabled, so
// toggles default to `true`; typing as NotificationSettings keeps this map
// exhaustive when a setting is added to the schema above.
export const NOTIFICATION_SETTINGS_DEFAULTS: NotificationSettings = {
  aiInteraction: true,
  connectionStatus: true,
  systemUpdate: true,
  agentRequested: true,
  agentUrgent: true,
  inboxThreshold: InboxThreshold.High,
};

const NOTIFICATION_SETTING_KEYS = Object.keys(NOTIFICATION_SETTINGS_DEFAULTS) as NotificationSettingKey[];

// Sparse view of the settings: what a device has explicitly chosen, and what a
// PATCH may carry. `.partial()` keeps the strict mode, so unknown keys are still
// rejected — only known settings may be persisted or updated.
export const notificationSettingsPatchSchema = notificationSettingsSchema.partial();
export type NotificationSettingsPatch = z.infer<typeof notificationSettingsPatchSchema>;

// PATCH input: the sparse settings plus retired toggles that older apps still
// send. updateSettingsBodySchema accepts a retired toggle and drops it, so it is
// never stored. sessionMessage: "agent finished a turn" pushes are no longer sent.
const notificationSettingsPatchInputSchema = notificationSettingsPatchSchema.extend({
  sessionMessage: z.boolean().optional(),
});

// Database reads validate known keys per key and keep retired keys, so an old
// sparse document stays readable after a setting leaves the public registry;
// resolveNotificationSettings emits only currently supported keys.
export const storedNotificationSettingsSchema = notificationSettingsPatchSchema.loose();
export type StoredNotificationSettings = z.infer<typeof storedNotificationSettingsSchema>;

// Untrusted, client-generated device identifier. Normalized to lowercase, then
// pinned to the canonical UUIDv4 shape: 122 random bits make it
// non-enumerable, and settings are always additionally scoped by the caller's
// userId so a leaked deviceId still cannot cross accounts.
const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const deviceIdSchema = z
  .string()
  .transform((value) => value.trim().toLowerCase())
  .pipe(z.string().regex(UUID_V4_REGEX, "deviceId must be a UUIDv4"));
export type DeviceId = z.infer<typeof deviceIdSchema>;

// PATCH body: every group optional, but at least one leaf setting must be present
// so a request always changes something. `.some` over the groups keeps the rule
// correct as future setting groups are added beside `notifications`. A body that
// carries only a retired toggle passes and changes nothing but updatedAt.
export const updateSettingsBodySchema = z
  .strictObject({
    notifications: notificationSettingsPatchInputSchema.optional(),
  })
  .refine(
    (body) =>
      Object.values(body).some(
        (group) => group !== undefined && Object.values(group).some((value) => value !== undefined),
      ),
    { message: "At least one setting must be provided" },
  )
  .transform((body) => {
    if (!body.notifications) {
      return {};
    }

    const { sessionMessage: _retired, ...notifications } = body.notifications;
    return { notifications };
  });
export type UpdateSettingsBody = z.infer<typeof updateSettingsBodySchema>;

// The released v1.16.0 app reads sessionMessage as a required bool, so every
// settings response keeps it, always false: "agent finished a turn" pushes are
// no longer sent. It is never stored or read internally.
export type NotificationSettingsView = NotificationSettings & { sessionMessage: false };

export type SettingsConfigurationView = {
  deviceId: string;
  notifications: NotificationSettingsView;
  updatedAt: string | null;
};

// Merge a device's stored (sparse) settings over the server defaults. Missing
// or invalid keys fall back to their default and keys no longer in the registry
// are dropped, so records that predate a schema change resolve without migration.
export function resolveNotificationSettings(
  stored: StoredNotificationSettings | undefined | null,
): NotificationSettings {
  if (!stored) {
    return { ...NOTIFICATION_SETTINGS_DEFAULTS };
  }

  const validStoredEntries = NOTIFICATION_SETTING_KEYS.flatMap((key) => {
    const value = notificationSettingsSchema.shape[key].safeParse(stored[key]);
    return value.success ? [[key, value.data] as const] : [];
  });
  const resolved = notificationSettingsSchema.safeParse({
    ...NOTIFICATION_SETTINGS_DEFAULTS,
    ...Object.fromEntries(validStoredEntries),
  });
  return resolved.success ? resolved.data : { ...NOTIFICATION_SETTINGS_DEFAULTS };
}

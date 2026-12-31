import { InboxThreshold, type NotificationToggleKey } from "./settings.js";

// Values are the wire contract shared with the client's NotificationCategory
// enum; the bridge sends them verbatim on POST /notifications/send.
export enum NotificationCategory {
  AiInteraction = "ai_interaction",
  // Retired: "agent finished a turn" pushes are no longer sent. Older bridges
  // still send it, so it stays accepted and every send answers turned_off.
  SessionMessage = "session_message",
  ConnectionStatus = "connection_status",
  SystemUpdate = "system_update",
  // New Sesori question pages and To-dos; filtered by the device's inboxThreshold.
  SesoriInbox = "sesori_inbox",
  // An agent or Sesori notifying because the user asked to be told.
  AgentRequested = "agent_requested",
  // An agent or Sesori notifying because something critical can't wait.
  AgentUrgent = "agent_urgent",
}

// Event types the server acts on. The bridge sends others too; data.eventType
// stays a free string.
export enum NotificationEventType {
  // Sent by released bridges (v1.16.0) under session_message; see
  // routes/notifications.ts for why it is re-categorised.
  ScheduledTaskRunFailed = "scheduled_task_run_failed",
  // Set by the server on the silent push of POST /notifications/dismiss. Apps
  // that don't know it show nothing, since the push has no title or body.
  NotificationDismissed = "notification_dismissed",
}

// Priority of a Sesori question page or To-dos item, as the bridge sends it.
export enum InboxPriority {
  Urgent = "urgent",
  High = "high",
  Normal = "normal",
  Whenever = "whenever",
}

// Categories a device silences with an on/off toggle. Typing as Record over
// every other category keeps this exhaustive: a new category cannot compile
// until it is mapped to a toggle that can silence it, or handled on its own.
export const NOTIFICATION_CATEGORY_TOGGLES: Record<
  Exclude<NotificationCategory, NotificationCategory.SesoriInbox | NotificationCategory.SessionMessage>,
  NotificationToggleKey
> = {
  [NotificationCategory.AiInteraction]: "aiInteraction",
  [NotificationCategory.ConnectionStatus]: "connectionStatus",
  [NotificationCategory.SystemUpdate]: "systemUpdate",
  [NotificationCategory.AgentRequested]: "agentRequested",
  [NotificationCategory.AgentUrgent]: "agentUrgent",
};

// Categories added with Sesori 2.0, which only apps that send a deviceId
// receive. They never fail open: a token without a deviceId is skipped, a device
// without stored settings gets the defaults, and a failed settings read sends
// nothing. Older categories keep failing open (see AGENTS.md).
export const SETTINGS_REQUIRED_NOTIFICATION_CATEGORIES: ReadonlySet<NotificationCategory> = new Set([
  NotificationCategory.SesoriInbox,
  NotificationCategory.AgentRequested,
  NotificationCategory.AgentUrgent,
]);

// The inbox priorities each threshold lets through.
const INBOX_THRESHOLD_PRIORITIES: Record<InboxThreshold, ReadonlySet<InboxPriority>> = {
  [InboxThreshold.Off]: new Set(),
  [InboxThreshold.Urgent]: new Set([InboxPriority.Urgent]),
  [InboxThreshold.High]: new Set([InboxPriority.Urgent, InboxPriority.High]),
  [InboxThreshold.Normal]: new Set([InboxPriority.Urgent, InboxPriority.High, InboxPriority.Normal]),
  [InboxThreshold.All]: new Set(Object.values(InboxPriority)),
};

export function inboxThresholdAllows(params: { threshold: InboxThreshold; priority: InboxPriority }): boolean {
  return INBOX_THRESHOLD_PRIORITIES[params.threshold].has(params.priority);
}

// Only these may arrive from a client; connection_status is server-originated.
export const CLIENT_SENDABLE_NOTIFICATION_CATEGORIES = [
  NotificationCategory.AiInteraction,
  NotificationCategory.SessionMessage,
  NotificationCategory.SystemUpdate,
  NotificationCategory.SesoriInbox,
  NotificationCategory.AgentRequested,
  NotificationCategory.AgentUrgent,
] as const;

// What POST /notifications/send answers about one push, first match wins (see
// NotificationService.sendToUser). The bridge relays it to the agent that sent it.
export enum NotificationSendOutcome {
  Sent = "sent",
  NoDevice = "no_device",
  TurnedOff = "turned_off",
  PermissionDenied = "permission_denied",
  InactiveDevices = "inactive_devices",
  PushError = "push_error",
}

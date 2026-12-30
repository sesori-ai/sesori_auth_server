import { z } from "zod";
import { devicePlatformSchema } from "./device.js";

// Where the report was drafted: the Settings entry, or an agent draft the
// user approved. Wire values shared with the app; renaming one breaks clients.
export enum IssueReportSource {
  Settings = "settings",
  Agent = "agent",
}

export const ISSUE_REPORT_TITLE_MAX_LENGTH = 200;
export const ISSUE_REPORT_DESCRIPTION_MAX_LENGTH = 8000;
export const ISSUE_REPORT_EXCERPT_MAX_LENGTH = 16_000;
const ISSUE_REPORT_CONTACT_EMAIL_MAX_LENGTH = 254;
const ISSUE_REPORT_VERSION_FIELD_MAX_LENGTH = 100;
const ISSUE_REPORT_SUBMISSION_ID_MAX_LENGTH = 100;

const versionFieldSchema = z.string().trim().min(1).max(ISSUE_REPORT_VERSION_FIELD_MAX_LENGTH);

// Present only when the user ticked the versions attachment. App version and
// OS are always known on the device; bridge and harness fields come from an
// agent draft only.
export const issueReportVersionsSchema = z.object({
  appVersion: versionFieldSchema,
  os: versionFieldSchema,
  bridgeVersion: versionFieldSchema.optional(),
  harness: versionFieldSchema.optional(),
  harnessVersion: versionFieldSchema.optional(),
});
export type IssueReportVersions = z.infer<typeof issueReportVersionsSchema>;

export const submitIssueReportBodySchema = z.object({
  // Stable per report: the To-do id for an agent draft, a UUID per Settings
  // editor. A resend with the same id is acknowledged as a duplicate.
  submissionId: z.string().trim().min(1).max(ISSUE_REPORT_SUBMISSION_ID_MAX_LENGTH),
  title: z.string().trim().min(1).max(ISSUE_REPORT_TITLE_MAX_LENGTH),
  description: z.string().trim().min(1).max(ISSUE_REPORT_DESCRIPTION_MAX_LENGTH),
  source: z.enum(IssueReportSource),
  platform: devicePlatformSchema,
  contactAllowed: z.boolean(),
  // Typed by a user whose account has no address. Kept here only: never logged
  // and never part of the GitHub issue.
  contactEmail: z.email().max(ISSUE_REPORT_CONTACT_EMAIL_MAX_LENGTH).optional(),
  versions: issueReportVersionsSchema.optional(),
  // Not trimmed: leading whitespace in a log excerpt can carry meaning.
  excerpt: z.string().min(1).max(ISSUE_REPORT_EXCERPT_MAX_LENGTH).optional(),
});
export type SubmitIssueReportBody = z.infer<typeof submitIssueReportBodySchema>;

/** What the GitHub issue may carry. */
export type MirroredIssueReport = Omit<SubmitIssueReportBody, "contactEmail">;

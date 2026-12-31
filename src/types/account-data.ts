import { AuthDbCollection } from "./mongo.js";

/** The field that ties a document to its account. */
export enum AccountDataKey {
  /** The account's own document. */
  Id = "_id",
  UserId = "userId",
  /** The derived product analytics key. */
  UserKey = "userKey",
}

export enum AccountDataRuleKind {
  Delete = "delete",
  NoAccountData = "no_account_data",
  /** The record of the deletion itself. It drops the account id once every part is done. */
  DeletionRecord = "deletion_record",
}

export type AccountDataRule =
  | { kind: AccountDataRuleKind.Delete; key: AccountDataKey }
  | { kind: AccountDataRuleKind.NoAccountData }
  | { kind: AccountDataRuleKind.DeletionRecord };

const byUserId: AccountDataRule = { kind: AccountDataRuleKind.Delete, key: AccountDataKey.UserId };
const noAccountData: AccountDataRule = { kind: AccountDataRuleKind.NoAccountData };

/**
 * What deleting an account does with each collection. A new collection doesn't compile until it is listed here.
 * The order is the order of deletion: the sign-ins first, `users` last.
 */
export const ACCOUNT_DATA_RULES = {
  [AuthDbCollection.OAuthAccounts]: byUserId,
  [AuthDbCollection.PasswordAccounts]: byUserId,
  [AuthDbCollection.ProductAnalyticsEvents]: { kind: AccountDataRuleKind.Delete, key: AccountDataKey.UserKey },
  [AuthDbCollection.DeviceTokens]: byUserId,
  [AuthDbCollection.DeviceKeys]: byUserId,
  [AuthDbCollection.Bridges]: byUserId,
  [AuthDbCollection.SettingsConfiguration]: byUserId,
  [AuthDbCollection.ActivationStates]: byUserId,
  [AuthDbCollection.DailyUsage]: byUserId,
  [AuthDbCollection.OptionalEmailPreferences]: byUserId,
  [AuthDbCollection.OptionalEmailSends]: byUserId,
  [AuthDbCollection.Feedback]: byUserId,
  [AuthDbCollection.IssueReports]: byUserId,
  [AuthDbCollection.Users]: { kind: AccountDataRuleKind.Delete, key: AccountDataKey.Id },
  [AuthDbCollection.OptionalEmailWebhookEvents]: noAccountData,
  [AuthDbCollection.OptionalEmailDailyQuota]: noAccountData,
  [AuthDbCollection.ServerFailures]: noAccountData,
  [AuthDbCollection.SignInSteps]: noAccountData,
  [AuthDbCollection.AccountDeletions]: { kind: AccountDataRuleKind.DeletionRecord },
} satisfies Record<AuthDbCollection, AccountDataRule>;

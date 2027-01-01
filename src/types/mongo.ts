export enum MongoDbDatabase {
  Auth = "oauth",
}

export enum AuthDbCollection {
  Users = "users",
  OAuthAccounts = "oauthAccounts",
  PasswordAccounts = "passwordAccounts",
  DailyUsage = "dailyUsage",
  DeviceTokens = "deviceTokens",
  Bridges = "bridges",
  DeviceKeys = "deviceKeys",
  ActivationStates = "activationStates",
  SettingsConfiguration = "settingsConfiguration",
  OptionalEmailPreferences = "optionalEmailPreferences",
  OptionalEmailWebhookEvents = "optionalEmailWebhookEvents",
  OptionalEmailSends = "optionalEmailSends",
  OptionalEmailDailyQuota = "optionalEmailDailyQuota",
  Feedback = "feedback",
  IssueReports = "issueReports",
  ProductAnalyticsEvents = "productAnalyticsEvents",
  ServerFailures = "serverFailures",
  SignInSteps = "signInSteps",
  AccountDeletions = "accountDeletions",
}

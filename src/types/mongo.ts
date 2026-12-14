export enum MongoDbDatabase {
  Auth = "oauth",
}

export enum AuthDbCollection {
  Users = "users",
  OAuthAccounts = "oauthAccounts",
  PasswordAccounts = "passwordAccounts",
  GlossaryEntries = "glossaryEntries",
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
  ProductAnalyticsEvents = "productAnalyticsEvents",
}

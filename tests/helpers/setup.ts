import * as crypto from "node:crypto";
import jwt from "jsonwebtoken";
import type { FastifyInstance } from "fastify";
import { ObjectId } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { PushInstallationDeletion } from "../../src/clients/firebase-installations-client.js";
import { GithubClient } from "../../src/clients/auth/github-client.js";
import { GoogleClient } from "../../src/clients/auth/google-client.js";
import type { OAuthClient } from "../../src/clients/auth/oauth-client.js";
import { type AppleAccessRevoker, AppleClient } from "../../src/clients/auth/apple-client.js";
import { AppleNativeVerifier } from "../../src/services/apple-native-verifier.js";
import { OpenAIClient } from "../../src/clients/openai-client.js";
import type { User, OAuthAccount } from "../../src/models/documents.js";
import { MongoDbAccessor } from "../../src/db/mongo-db-accessor.js";
import { MongoDbConnector } from "../../src/db/mongo-db-connector.js";
import { MongoDbDatabase, AuthDbCollection } from "../../src/types/mongo.js";
import { StateStore } from "../../src/lib/state-store.js";
import { BridgeRepository } from "../../src/repositories/bridge-repo.js";
import { DailyUsageRepository } from "../../src/repositories/daily-usage-repo.js";
import { DeviceTokenRepository } from "../../src/repositories/device-token-repo.js";
import { OAuthAccountRepository } from "../../src/repositories/oauth-account-repo.js";
import { PasswordAccountRepository } from "../../src/repositories/password-account-repo.js";
import { UserRepository } from "../../src/repositories/user-repo.js";
import { ActivationStateRepository } from "../../src/repositories/activation-state-repo.js";
import { SettingsConfigurationRepository } from "../../src/repositories/settings-configuration-repo.js";
import { FeedbackRepository } from "../../src/repositories/feedback-repo.js";
import { DeviceKeyRepository } from "../../src/repositories/device-key-repo.js";
import { IssueReportRepository } from "../../src/repositories/issue-report-repo.js";
import { ProductAnalyticsEventRepository } from "../../src/repositories/product-analytics-event-repo.js";
import { buildApp } from "../../src/server.js";
import { AuthService } from "../../src/services/auth-service.js";
import { ActivationService } from "../../src/services/activation-service.js";
import { BridgeService } from "../../src/services/bridge-service.js";
import { BridgeStateTracker } from "../../src/services/bridge-state-tracker.js";
import { NotificationService } from "../../src/services/notification-service.js";
import { PendingAuthStore } from "../../src/services/pending-auth-store.js";
import { SessionMetadataService } from "../../src/services/session-metadata-service.js";
import { InstallScriptService } from "../../src/services/install-script-service.js";
import { LegalDocumentService } from "../../src/services/legal-document-service.js";
import { TokenService } from "../../src/services/token-service.js";
import { VoiceService } from "../../src/services/voice-service.js";
import { SignInStepRepository } from "../../src/repositories/sign-in-step-repo.js";
import { ServerFailureRepository } from "../../src/repositories/server-failure-repo.js";
import { BackgroundTask } from "../../src/models/server-failure.js";
import { SignInStepService } from "../../src/services/sign-in-step-service.js";
import { AccountDataRepository } from "../../src/repositories/account-data-repo.js";
import { AccountDeletionRepository } from "../../src/repositories/account-deletion-repo.js";
import { AccountDeletionProofService } from "../../src/services/account-deletion-proof-service.js";
import { AccountDeletionService } from "../../src/services/account-deletion-service.js";
import { ServerFailureService } from "../../src/services/server-failure-service.js";
import { OmnioAccessPolicy } from "../../src/services/omnio-access-policy.js";
import type { OmnioInteractionService } from "../../src/services/omnio-interaction-service.js";
import { VoiceSummaryService } from "../../src/services/voice-summary-service.js";
import type { AsyncTranscriptionClient } from "../../src/clients/async-transcription-client.js";
import type { RealtimeRouteService } from "../../src/routes/voice-realtime-socket.js";
import { MAX_REALTIME_EVENT_BYTES } from "../../src/models/voice.js";
import { MAX_BINARY_BYTES, MAX_TEXT_BYTES } from "../../src/routes/voice-realtime-support.js";
import { AppClientPresenceService } from "../../src/services/app-client-presence-service.js";
import { ProductAnalyticsEventService } from "../../src/services/product-analytics-event-service.js";
import { ProductAnalyticsPreferenceService } from "../../src/services/product-analytics-preference-service.js";
import { SettingsService } from "../../src/services/settings-service.js";
import { FeedbackService } from "../../src/services/feedback-service.js";
import { DeviceKeyService } from "../../src/services/device-key-service.js";
import { IssueReportService } from "../../src/services/issue-report-service.js";
import type { GithubIssueCreator } from "../../src/clients/github-issues-client.js";
import { FakeGithubIssues } from "./fake-github-issues.js";
import { FakeEmailSender } from "./fake-email-sender.js";
import { FakeRelay } from "./fake-relay.js";
import type { RelayConnectionCloser } from "../../src/clients/relay-client.js";
import { RelayConnectionService } from "../../src/services/relay-connection-service.js";
import type { TransactionalEmailSender } from "../../src/clients/resend-email-client.js";
import { OptionalEmailRecipientRepository } from "../../src/repositories/optional-email-recipient-repo.js";
import { DesktopLinkEmailService } from "../../src/services/desktop-link-email-service.js";
import type { OptionalEmailUnsubscribeService } from "../../src/services/optional-email-unsubscribe-service.js";
import type { OptionalEmailWebhookService } from "../../src/services/optional-email-webhook-service.js";
import type { ResendWebhookVerifier } from "../../src/services/resend-webhook-verifier.js";
import { loadConfig, type Config } from "../../src/config.js";
import { ProductAnalyticsPreference } from "../../src/types/product-analytics.js";
import { AsyncTranscriptionPublicErrorPolicy } from "../../src/types/transcription.js";

export type TestUser = {
  userId: string;
  accessToken: string;
  refreshToken: string;
  provider: string;
  providerUserId: string;
};

export type TestContext = {
  app: FastifyInstance;
  /**
   * Exposed for test scenarios that require direct DB access (e.g., seeding quota state
   * or verifying persisted documents). Prefer API-based assertions where possible;
   * direct DB access can mask validation or business-logic bugs.
   */
  accountDeletionService: AccountDeletionService;
  accountDeletionProofService: AccountDeletionProofService;
  dbAccessor: MongoDbAccessor;
  tokenService: TokenService;
  pendingAuthStore: PendingAuthStore;
  appClientPresenceService: AppClientPresenceService;
  serverFailureService: ServerFailureService;
  signInStepService: SignInStepService;
  cleanup: () => Promise<void>;
  createUser: (opts?: {
    provider?: string;
    providerUserId?: string;
    createdAt?: Date;
    email?: string | null;
  }) => Promise<TestUser>;
  createExpiredRefreshToken: (userId: string) => string;
  createExpiredAccessToken: (opts: { userId: string; provider: string; providerUserId: string }) => string;
};

export type TestAppOverrides = {
  githubClient?: OAuthClient;
  googleClient?: OAuthClient;
  appleClient?: OAuthClient;
  appleNativeVerifier?: AppleNativeVerifier;
  appleAccess?: AppleAccessRevoker;
  deletionProofClock?: () => number;
  notificationService?: NotificationService;
  bridgeStateTracker?: BridgeStateTracker;
  bridgeService?: BridgeService;
  sessionMetadataService?: SessionMetadataService;
  installScriptService?: InstallScriptService;
  legalDocumentService?: LegalDocumentService;
  activationService?: ActivationService;
  appClientPresenceService?: AppClientPresenceService;
  settingsService?: SettingsService;
  issueReportGithub?: GithubIssueCreator;
  serverFailureService?: ServerFailureService;
  emailSender?: TransactionalEmailSender;
  relay?: RelayConnectionCloser;
  voiceService?: VoiceService;
  /** Registers the Omnio routes when set; they stay unregistered by default, as without a US Soniox key. */
  omnioInteractionService?: OmnioInteractionService | null;
  realtimeService?: RealtimeRouteService;
  asyncTranscriptionClient?: AsyncTranscriptionClient;
  asyncTranscriptionPublicErrorPolicy?: AsyncTranscriptionPublicErrorPolicy;
  configOverrides?: Partial<Config>;
  builtAt?: string | null;
  builtCommit?: string | null;
  optionalEmail?: {
    unsubscribeService?: OptionalEmailUnsubscribeService;
    webhook?: {
      verifier: ResendWebhookVerifier;
      service: OptionalEmailWebhookService;
    };
  };
};

export type { OAuthClient };

export const testProductAnalyticsPseudonymizationKey = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");

export async function createTestApp(overrides?: TestAppOverrides): Promise<TestContext> {
  const { privateKey: privPem, publicKey: pubPem } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  // Prefer an externally-provided MongoDB (faster local-dev cycle, CI cache
  // hits, no first-run binary download). Fall back to mongodb-memory-server
  // for hermetic CI runs and contributor convenience.
  let mongoServer: MongoMemoryServer | null = null;
  let mongoUri: string;
  if (process.env.MONGODB_URI_TEST) {
    mongoUri = process.env.MONGODB_URI_TEST;
  } else {
    mongoServer = await MongoMemoryServer.create();
    mongoUri = mongoServer.getUri();
  }
  process.env.AUTH_BASE_URL ??= "https://api.sesori.com";
  process.env.MONGODB_URI = mongoUri;
  process.env.JWT_PRIVATE_KEY = privPem;
  process.env.JWT_PUBLIC_KEY = pubPem;
  process.env.GITHUB_CLIENT_ID ??= "test-github-client-id";
  process.env.GITHUB_CLIENT_SECRET ??= "test-github-client-secret";
  process.env.GOOGLE_CLIENT_ID ??= "test-google-client-id";
  process.env.GOOGLE_CLIENT_SECRET ??= "test-google-client-secret";
  process.env.APPLE_CLIENT_ID ??= "test-apple-client-id";
  process.env.APPLE_IOS_CLIENT_ID ??= "test.ios.bundle";
  process.env.APPLE_TEAM_ID ??= "TESTTEAM";
  process.env.APPLE_KEY_ID ??= "TESTKEY";
  process.env.APPLE_PRIVATE_KEY ??= "-----BEGIN PRIVATE KEY-----\ntestkey\n-----END PRIVATE KEY-----\n";
  process.env.ALLOWED_REDIRECT_URIS ??= "myapp://oauth/callback,https://app.example.com/oauth/callback";
  process.env.RELAY_URL ??= "ws://localhost:8080";
  process.env.RELAY_WEBHOOK_SECRET ??= "test-relay-secret";
  process.env.ISSUE_REPORTS_GITHUB_APP_ID ??= "1";
  process.env.ISSUE_REPORTS_GITHUB_APP_PRIVATE_KEY ??=
    "-----BEGIN PRIVATE KEY-----\ntestkey\n-----END PRIVATE KEY-----\n";
  process.env.ISSUE_REPORTS_GITHUB_INSTALLATION_ID ??= "2";
  process.env.ISSUE_REPORTS_GITHUB_REPO ??= "sesori-ai/issue-reports-test";
  process.env.RESEND_API_KEY ??= "re_test";
  process.env.TRANSACTIONAL_EMAIL_FROM ??= "Sesori <hello@example.com>";
  process.env.OPENAI_API_KEY ??= "test-openai-api-key";
  process.env.OPENAI_TRANSCRIPTION_MODEL ??= "gpt-transcribe";
  process.env.ASYNC_TRANSCRIPTION_PROVIDER ??= "openai";
  process.env.OMNIO_ALLOWED_EMAILS ??= "";
  process.env.SERVER_FAILURES_READER_USER_IDS ??= "0123456789abcdef01234567";
  process.env.PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY ??= testProductAnalyticsPseudonymizationKey.toString("base64");
  process.env.FCM_SA_JSON ??= Buffer.from(
    JSON.stringify({
      type: "service_account",
      project_id: "test-project",
      private_key_id: "test-key-id",
      private_key: "-----BEGIN PRIVATE KEY-----\nfakekey\n-----END PRIVATE KEY-----\n",
      client_email: "test@test-project.iam.gserviceaccount.com",
      client_id: "123456789",
      auth_uri: "https://accounts.google.com/o/oauth2/auth",
      token_uri: "https://oauth2.googleapis.com/token",
      auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
      client_x509_cert_url:
        "https://www.googleapis.com/robot/v1/metadata/x509/test%40test-project.iam.gserviceaccount.com",
      universe_domain: "googleapis.com",
    }),
  ).toString("base64");

  const config = loadConfig();
  const realtimeEnabled =
    overrides?.configOverrides?.REALTIME_TRANSCRIPTION_ENABLED ?? overrides?.realtimeService !== undefined;
  const effectiveConfig: Config = {
    ...config,
    ...overrides?.configOverrides,
    REALTIME_TRANSCRIPTION_ENABLED: realtimeEnabled,
  };

  const dbConnector = new MongoDbConnector({ connectionString: mongoUri });
  const dbAccessor = new MongoDbAccessor(dbConnector);

  await dbAccessor.getDb(MongoDbDatabase.Auth).dropDatabase();
  await dbAccessor.ensureIndexes();

  const userRepo = new UserRepository(dbAccessor);
  const oauthAccountRepo = new OAuthAccountRepository(dbAccessor);
  const passwordAccountRepo = new PasswordAccountRepository(dbAccessor);
  const dailyUsageRepo = new DailyUsageRepository(dbAccessor);
  const deviceTokenRepo = new DeviceTokenRepository(dbAccessor);
  const bridgeRepo = new BridgeRepository(dbAccessor);
  const activationStateRepo = new ActivationStateRepository(dbAccessor);
  const settingsRepo = new SettingsConfigurationRepository(dbAccessor);
  const feedbackRepo = new FeedbackRepository(dbAccessor);

  const tokenService = new TokenService(privPem, pubPem);
  const stateStore = new StateStore();
  const pendingAuthStore = new PendingAuthStore();

  const openai = new OpenAIClient({
    apiKey: "test-key",
    model: "gpt-transcribe",
    pseudonymizationKey: testProductAnalyticsPseudonymizationKey,
  });
  const githubClient = overrides?.githubClient ?? new GithubClient();
  const googleClient = overrides?.googleClient ?? new GoogleClient();
  const appleClient =
    overrides?.appleClient ??
    new AppleClient({
      teamId: effectiveConfig.APPLE_TEAM_ID,
      keyId: effectiveConfig.APPLE_KEY_ID,
      privateKey: effectiveConfig.APPLE_PRIVATE_KEY,
    });
  const appleNativeVerifier =
    overrides?.appleNativeVerifier ??
    new AppleNativeVerifier({
      clientId: effectiveConfig.APPLE_CLIENT_ID,
      iosClientId: effectiveConfig.APPLE_IOS_CLIENT_ID,
    });

  const settingsService = overrides?.settingsService ?? new SettingsService({ settingsRepo });
  const feedbackService = new FeedbackService({ feedbackRepo });
  const deviceKeyService = new DeviceKeyService({ deviceKeyRepo: new DeviceKeyRepository(dbAccessor), userRepo });
  const serverFailureService =
    overrides?.serverFailureService ??
    new ServerFailureService({ serverFailureRepo: new ServerFailureRepository(dbAccessor) });
  const signInStepService = new SignInStepService({ signInStepRepo: new SignInStepRepository(dbAccessor) });
  const issueReportService = new IssueReportService({
    issueReportRepo: new IssueReportRepository(dbAccessor),
    github: overrides?.issueReportGithub ?? new FakeGithubIssues(),
    onMirrorFailed: (args) =>
      serverFailureService.recordBackground({ task: BackgroundTask.IssueReportMirror, ...args }),
  });
  const notificationService =
    overrides?.notificationService ?? new NotificationService(deviceTokenRepo, null, settingsService);
  const bridgeStateTracker = overrides?.bridgeStateTracker ?? new BridgeStateTracker({ notificationService });
  const relayConnectionService = new RelayConnectionService({
    relay: overrides?.relay ?? new FakeRelay(),
    onCallFailed: (args) =>
      serverFailureService.recordBackground({ task: BackgroundTask.RelayConnectionClose, ...args }),
    retryDelaysMs: [0, 0],
  });
  const accountDeletionService = new AccountDeletionService({
    deletionRepo: new AccountDeletionRepository(dbAccessor),
    dataRepo: new AccountDataRepository(dbAccessor),
    userRepo,
    relayConnectionService,
    pseudonymizationKey: testProductAnalyticsPseudonymizationKey,
    pushInstallations: { delete: async () => PushInstallationDeletion.Deleted },
    onPushIdFailed: (args) => serverFailureService.recordBackground({ task: BackgroundTask.PushIdDeletion, ...args }),
    onPassFailed: (args) => serverFailureService.recordBackground({ task: BackgroundTask.AccountDeletion, ...args }),
  });
  const accountDeletionProofService = new AccountDeletionProofService({
    oauthAccountRepo,
    passwordAccountRepo,
    accountDeletionService,
    apple: overrides?.appleAccess ?? { exchangeNativeCode: async () => null, revoke: async () => undefined },
    clock: overrides?.deletionProofClock,
  });
  const bridgeService =
    overrides?.bridgeService ?? new BridgeService({ bridgeRepo, bridgeStateTracker, relayConnectionService });
  const activationService =
    overrides?.activationService ??
    new ActivationService({ activationStateRepo, bridgeRepo, dailyUsageRepo, deviceTokenRepo, userRepo });
  const appClientPresenceService =
    overrides?.appClientPresenceService ?? new AppClientPresenceService({ deviceTokenRepo });
  const productAnalyticsPreferenceService = new ProductAnalyticsPreferenceService({
    userRepo,
    pseudonymizationKey: testProductAnalyticsPseudonymizationKey,
  });
  const productAnalyticsEventService = new ProductAnalyticsEventService({
    preferenceService: productAnalyticsPreferenceService,
    eventRepo: new ProductAnalyticsEventRepository({ accessor: dbAccessor }),
  });
  const authService = new AuthService({
    tokenService,
    userRepo,
    oauthAccountRepo,
    passwordAccountRepo,
    bridgeService,
    relayConnectionService,
    emailResolver: new OptionalEmailRecipientRepository(dbAccessor),
  });
  const voiceService =
    overrides?.voiceService ??
    new VoiceService({
      transcriptionClient: overrides?.asyncTranscriptionClient ?? openai,
      dailyUsageRepo,
      dailyLimitSeconds: effectiveConfig.DAILY_TRANSCRIPTION_LIMIT_SECONDS,
      publicErrorPolicy:
        overrides?.asyncTranscriptionPublicErrorPolicy ?? AsyncTranscriptionPublicErrorPolicy.DetailedV1,
      onUsageWriteFailed: (args) =>
        serverFailureService.recordBackground({ task: BackgroundTask.TranscriptionUsageWrite, ...args }),
    });
  const sessionMetadataService =
    overrides?.sessionMetadataService ?? new SessionMetadataService({ openai, dailyUsageRepo, model: "gpt-4o-mini" });
  const desktopLinkEmailService = new DesktopLinkEmailService({
    authService,
    dailyUsageRepo,
    sender: overrides?.emailSender ?? new FakeEmailSender(),
  });
  const installScriptService = overrides?.installScriptService ?? new InstallScriptService();
  const legalDocumentService =
    overrides?.legalDocumentService ??
    new LegalDocumentService({
      termsText: "# Test Terms\n",
      privacyText: "# Test Privacy\n",
      cookiesText: "# Test Cookies\n",
    });

  const app = await buildApp({
    config: effectiveConfig,
    authService,
    bridgeService,
    tokenService,
    voiceService,
    sessionMetadataService,
    voiceOmnio: {
      accessPolicy: new OmnioAccessPolicy({ allowlist: effectiveConfig.OMNIO_ALLOWED_EMAILS, authService }),
      omnioInteractionService: overrides?.omnioInteractionService ?? null,
      voiceSummaryService: new VoiceSummaryService({ openai, dailyUsageRepo, model: "gpt-6-luna" }),
    },
    desktopLinkEmailService,
    installScriptService,
    legalDocumentService,
    deviceTokenRepo,
    appClientPresenceService,
    settingsService,
    feedbackService,
    deviceKeyService,
    issueReportService,
    serverFailureService,
    accountDeletionService,
    accountDeletionProofService,
    signInStepService,
    notificationService,
    activationService,
    stateStore,
    githubClient,
    googleClient,
    appleClient,
    appleNativeVerifier,
    pendingAuthStore,
    productAnalyticsPreferenceService,
    productAnalyticsEventService,
    optionalEmail: overrides?.optionalEmail,
    realtime:
      overrides?.realtimeService && effectiveConfig.REALTIME_TRANSCRIPTION_ENABLED
        ? {
            realtimeService: overrides.realtimeService,
            routePolicy: {
              firstFrameTimeoutMs: effectiveConfig.REALTIME_FIRST_FRAME_TIMEOUT_MS,
              maxTextFrameBytes: MAX_TEXT_BYTES,
              maxAudioFrameBytes: MAX_BINARY_BYTES,
              maxOutboundEventBytes: MAX_REALTIME_EVENT_BYTES,
              outboundBufferMaxBytes: effectiveConfig.REALTIME_OUTBOUND_BUFFER_MAX_BYTES,
            },
          }
        : undefined,
    builtAt: overrides?.builtAt ?? null,
    builtCommit: overrides?.builtCommit ?? null,
  });
  await app.ready();

  async function createUser(
    opts: { provider?: string; providerUserId?: string; createdAt?: Date; email?: string | null } = {},
  ): Promise<TestUser> {
    const provider = opts.provider ?? "github";
    const providerUserId = opts.providerUserId ?? new ObjectId().toHexString();
    const userId = new ObjectId();
    const now = opts.createdAt ?? new Date();

    await dbAccessor.getCollection<User>(MongoDbDatabase.Auth, AuthDbCollection.Users).insertOne({
      _id: userId,
      tokenVersion: 0,
      createdAt: now,
      updatedAt: now,
      productAnalyticsPreference: ProductAnalyticsPreference.Enabled,
      productAnalyticsPreferenceUpdatedAt: now,
      productAnalyticsPreferenceRevision: 1,
      productAnalyticsPreferenceLastOperationId: null,
    });
    await dbAccessor.getCollection<OAuthAccount>(MongoDbDatabase.Auth, AuthDbCollection.OAuthAccounts).insertOne({
      _id: new ObjectId(),
      userId,
      provider,
      providerUserId,
      providerUsername: `testuser_${userId.toHexString()}`,
      ...(opts.email === undefined ? {} : { email: opts.email }),
      createdAt: now,
      updatedAt: now,
    });

    const userIdStr = userId.toHexString();
    const accessToken = tokenService.signAccessToken({
      userId: userIdStr,
      provider,
      providerUserId,
    });
    const refreshToken = tokenService.signRefreshToken({
      userId: userIdStr,
      tokenVersion: 0,
    });

    return {
      userId: userIdStr,
      accessToken,
      refreshToken,
      provider,
      providerUserId,
    };
  }

  function createExpiredRefreshToken(userId: string): string {
    const now = Math.floor(Date.now() / 1000);
    return jwt.sign(
      {
        tokenType: "refresh",
        userId,
        tokenVersion: 0,
        iss: "auth-backend",
        aud: "mobile",
        iat: now - 7200,
        exp: now - 3600,
      },
      privPem,
      { algorithm: "RS256" },
    );
  }

  function createExpiredAccessToken(opts: { userId: string; provider: string; providerUserId: string }): string {
    const now = Math.floor(Date.now() / 1000);
    return jwt.sign(
      {
        tokenType: "access",
        userId: opts.userId,
        provider: opts.provider,
        providerUserId: opts.providerUserId,
        iss: "auth-backend",
        aud: "mobile",
        iat: now - 7200,
        exp: now - 3600,
      },
      privPem,
      { algorithm: "RS256" },
    );
  }

  async function cleanup(): Promise<void> {
    await bridgeStateTracker.dispose();
    await app.close();
    await accountDeletionService.dispose();
    await relayConnectionService.dispose();
    await serverFailureService.drain();
    await signInStepService.drain();
    await dbAccessor.getDb(MongoDbDatabase.Auth).dropDatabase();
    await dbConnector.close();
    if (mongoServer) {
      await mongoServer.stop();
    }
  }

  return {
    app,
    accountDeletionService,
    accountDeletionProofService,
    dbAccessor,
    tokenService,
    pendingAuthStore,
    appClientPresenceService,
    serverFailureService,
    signInStepService,
    cleanup,
    createUser,
    createExpiredRefreshToken,
    createExpiredAccessToken,
  };
}

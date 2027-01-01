import { readFile } from "node:fs/promises";
import * as admin from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";
import { AppleClient } from "./clients/auth/apple-client.js";
import { GithubClient } from "./clients/auth/github-client.js";
import { FirebaseInstallationsClient } from "./clients/firebase-installations-client.js";
import { GithubIssuesClient } from "./clients/github-issues-client.js";
import { GoogleClient } from "./clients/auth/google-client.js";
import { OpenAIClient } from "./clients/openai-client.js";
import { SonioxTranscriptionClient, type SonioxAsyncSdk } from "./clients/soniox-transcription-client.js";
import { SonioxRealtimeClient } from "./clients/soniox-realtime-transcription-client.js";
import { createSonioxRealtimeSdk, createSonioxRealtimeSdkOptions } from "./clients/soniox-realtime-sdk-factory.js";
import type { AsyncTranscriptionClient } from "./clients/async-transcription-client.js";
import {
  AsyncTranscriptionProvider,
  AsyncTranscriptionPublicErrorPolicy,
  SONIOX_REST_URL_BY_REGION,
} from "./types/transcription.js";
import { loadConfig } from "./config.js";
import { loadEncryptedEnv } from "./lib/encrypted-env.js";
import { MongoDbAccessor } from "./db/mongo-db-accessor.js";
import { MongoDbConnector } from "./db/mongo-db-connector.js";
import { getBuiltAtUrl, getCommitUrl, readBuiltAt, readCommit } from "./lib/build-info.js";
import { getLegalDocumentUrl } from "./lib/legal-document-paths.js";
import stateStore from "./lib/state-store.js";
import { InstallScriptService } from "./services/install-script-service.js";
import { BridgeRepository } from "./repositories/bridge-repo.js";
import { DailyUsageRepository } from "./repositories/daily-usage-repo.js";
import { DeviceTokenRepository } from "./repositories/device-token-repo.js";
import { OAuthAccountRepository } from "./repositories/oauth-account-repo.js";
import { PasswordAccountRepository } from "./repositories/password-account-repo.js";
import { UserRepository } from "./repositories/user-repo.js";
import { ActivationStateRepository } from "./repositories/activation-state-repo.js";
import { SettingsConfigurationRepository } from "./repositories/settings-configuration-repo.js";
import { FeedbackRepository } from "./repositories/feedback-repo.js";
import { DeviceKeyRepository } from "./repositories/device-key-repo.js";
import { IssueReportRepository } from "./repositories/issue-report-repo.js";
import { ProductAnalyticsEventRepository } from "./repositories/product-analytics-event-repo.js";
import { buildApp } from "./server.js";
import { MAX_REALTIME_EVENT_BYTES } from "./models/voice.js";
import { MAX_BINARY_BYTES, MAX_TEXT_BYTES } from "./routes/voice-realtime-support.js";
import { AuthService } from "./services/auth-service.js";
import { ActivationReminderService } from "./services/activation-reminder-service.js";
import { ActivationService } from "./services/activation-service.js";
import { AppleNativeVerifier } from "./services/apple-native-verifier.js";
import { BridgeService } from "./services/bridge-service.js";
import { BridgeStateTracker } from "./services/bridge-state-tracker.js";
import { LegalDocumentService } from "./services/legal-document-service.js";
import { NotificationService } from "./services/notification-service.js";
import { PendingAuthStore } from "./services/pending-auth-store.js";
import { SessionMetadataService } from "./services/session-metadata-service.js";
import { TokenService } from "./services/token-service.js";
import { VoiceService } from "./services/voice-service.js";
import { OmnioAccessPolicy } from "./services/omnio-access-policy.js";
import { OmnioInteractionService } from "./services/omnio-interaction-service.js";
import { VoiceSummaryService } from "./services/voice-summary-service.js";
import { createSonioxInteractionsClient } from "./clients/soniox-interactions-client.js";
import { RealtimeTranscriptionService } from "./services/realtime-transcription-service.js";
import { AppClientPresenceService } from "./services/app-client-presence-service.js";
import { ProductAnalyticsEventService } from "./services/product-analytics-event-service.js";
import { ProductAnalyticsPreferenceService } from "./services/product-analytics-preference-service.js";
import { SettingsService } from "./services/settings-service.js";
import { FeedbackService } from "./services/feedback-service.js";
import { DeviceKeyService } from "./services/device-key-service.js";
import { AccountDataRepository } from "./repositories/account-data-repo.js";
import { AccountDeletionRepository } from "./repositories/account-deletion-repo.js";
import { AccountDeletionProofService } from "./services/account-deletion-proof-service.js";
import { AccountDeletionService } from "./services/account-deletion-service.js";
import { IssueReportService } from "./services/issue-report-service.js";
import { ServerFailureRepository } from "./repositories/server-failure-repo.js";
import { SignInStepRepository } from "./repositories/sign-in-step-repo.js";
import { BackgroundTask } from "./models/server-failure.js";
import { ServerFailureService } from "./services/server-failure-service.js";
import { SignInStepService } from "./services/sign-in-step-service.js";
import { OptionalEmailRecipientRepository } from "./repositories/optional-email-recipient-repo.js";
import { DesktopLinkEmailService } from "./services/desktop-link-email-service.js";
import { ResendEmailClient } from "./clients/resend-email-client.js";
import { RelayClient } from "./clients/relay-client.js";
import { RelayConnectionService } from "./services/relay-connection-service.js";
import { createShutdownHandler } from "./shutdown.js";
import { createOptionalEmailRouteServices } from "./optional-email-composition.js";

async function main() {
  loadEncryptedEnv({ env: process.env });
  const config = loadConfig();

  const dbConnector = new MongoDbConnector({
    connectionString: config.MONGODB_URI,
    clientOptions: {
      connectTimeoutMS: 10_000,
      // Driver 7.8 made `timeoutMS` a no-op (CVE-2026-119179). These keep the
      // 10 s bound on finding a server and on getting a pooled connection.
      // socketTimeoutMS stays unset (no limit): startup index builds and
      // backfills can legitimately wait longer than 10 s on one reply.
      serverSelectionTimeoutMS: 10_000,
      waitQueueTimeoutMS: 10_000,
      maxPoolSize: 50,
      minPoolSize: 5,
      maxIdleTimeMS: 60_000,
    },
    onError: (error) => console.error("MongoDB error:", error),
    onOpen: () => console.log("MongoDB connected"),
    onClose: () => console.log("MongoDB connection closed"),
  });

  const dbAccessor = new MongoDbAccessor(dbConnector);

  const optionalEmail = createOptionalEmailRouteServices({
    dbAccessor,
    unsubscribeSigningSecret: config.OPTIONAL_EMAIL_UNSUBSCRIBE_SIGNING_SECRET,
    webhookSigningSecret: config.RESEND_WEBHOOK_SECRET,
  });

  console.log("Creating indexes...");
  await dbAccessor.ensureIndexes();
  console.log("Indexes ready");

  const userRepo = new UserRepository(dbAccessor);
  await userRepo.assertProductAnalyticsPreferenceBackfillComplete();
  const oauthAccountRepo = new OAuthAccountRepository(dbAccessor);
  const passwordAccountRepo = new PasswordAccountRepository(dbAccessor);
  const dailyUsageRepo = new DailyUsageRepository(dbAccessor);
  const deviceTokenRepo = new DeviceTokenRepository(dbAccessor);
  const backfilledDeviceTokens = await deviceTokenRepo.backfillKind();
  if (backfilledDeviceTokens > 0) {
    console.log(`[DeviceTokens] Backfilled kind "token" on ${backfilledDeviceTokens} rows`);
  }
  const bridgeRepo = new BridgeRepository(dbAccessor);
  const activationStateRepo = new ActivationStateRepository(dbAccessor);
  const settingsRepo = new SettingsConfigurationRepository(dbAccessor);
  const feedbackRepo = new FeedbackRepository(dbAccessor);
  const deviceKeyRepo = new DeviceKeyRepository(dbAccessor);
  const issueReportRepo = new IssueReportRepository(dbAccessor);

  const tokenService = new TokenService(config.JWT_PRIVATE_KEY, config.JWT_PUBLIC_KEY);
  const pendingAuthStore = new PendingAuthStore({
    maxSessions: config.PENDING_AUTH_MAX_SESSIONS,
  });
  console.log("JWT keys loaded");

  let messaging: ReturnType<typeof getMessaging> | null = null;
  try {
    const fcmObject = config.FCM_SA_JSON;
    admin.initializeApp({
      credential: admin.cert({
        clientEmail: fcmObject.client_email,
        privateKey: fcmObject.private_key,
        projectId: fcmObject.project_id,
      }),
    });
    messaging = getMessaging();
    console.log("Firebase Admin SDK initialized");
  } catch (error) {
    console.warn(
      "Firebase Admin SDK initialization failed (push notifications disabled):",
      error instanceof Error ? error.message : String(error),
    );
  }

  const settingsService = new SettingsService({ settingsRepo });
  const feedbackService = new FeedbackService({ feedbackRepo });
  const deviceKeyService = new DeviceKeyService({ deviceKeyRepo, userRepo });
  const serverFailureService = new ServerFailureService({ serverFailureRepo: new ServerFailureRepository(dbAccessor) });
  const signInStepService = new SignInStepService({ signInStepRepo: new SignInStepRepository(dbAccessor) });
  const issueReportService = new IssueReportService({
    issueReportRepo,
    github: new GithubIssuesClient({
      appId: config.ISSUE_REPORTS_GITHUB_APP_ID,
      privateKey: config.ISSUE_REPORTS_GITHUB_APP_PRIVATE_KEY,
      installationId: config.ISSUE_REPORTS_GITHUB_INSTALLATION_ID,
      repo: config.ISSUE_REPORTS_GITHUB_REPO,
    }),
    onMirrorFailed: (args) =>
      serverFailureService.recordBackground({ task: BackgroundTask.IssueReportMirror, ...args }),
  });
  const notificationService = new NotificationService(deviceTokenRepo, messaging, settingsService);
  const bridgeStateTracker = new BridgeStateTracker({ notificationService });
  const relayConnectionService = new RelayConnectionService({
    relay: new RelayClient({ relayUrl: config.RELAY_URL, secret: config.RELAY_WEBHOOK_SECRET }),
    onCallFailed: (args) =>
      serverFailureService.recordBackground({ task: BackgroundTask.RelayConnectionClose, ...args }),
  });
  const bridgeService = new BridgeService({ bridgeRepo, bridgeStateTracker, relayConnectionService });
  const pushInstallations = new FirebaseInstallationsClient();
  const accountDeletionService = new AccountDeletionService({
    deletionRepo: new AccountDeletionRepository(dbAccessor),
    dataRepo: new AccountDataRepository(dbAccessor),
    userRepo,
    relayConnectionService,
    pseudonymizationKey: config.PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY,
    pushInstallations,
    onPushIdFailed: (args) => serverFailureService.recordBackground({ task: BackgroundTask.PushIdDeletion, ...args }),
    onPassFailed: (args) => serverFailureService.recordBackground({ task: BackgroundTask.AccountDeletion, ...args }),
  });
  const activationService = new ActivationService({
    activationStateRepo,
    bridgeRepo,
    dailyUsageRepo,
    deviceTokenRepo,
    userRepo,
  });
  const appClientPresenceService = new AppClientPresenceService({ deviceTokenRepo });
  const productAnalyticsPreferenceService = new ProductAnalyticsPreferenceService({
    userRepo,
    pseudonymizationKey: config.PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY,
  });
  const productAnalyticsEventService = new ProductAnalyticsEventService({
    preferenceService: productAnalyticsPreferenceService,
    eventRepo: new ProductAnalyticsEventRepository({ accessor: dbAccessor }),
  });
  const activationReminderService = new ActivationReminderService({
    activationStateRepo,
    notificationService,
    options: {
      enabled: config.ACTIVATION_REMINDERS_ENABLED,
      sweepIntervalMs: config.ACTIVATION_SWEEP_INTERVAL_MS,
      bridgeReminder1DelayMs: config.ACTIVATION_BRIDGE_REMINDER_1_DELAY_MS,
      bridgeReminder2DelayMs: config.ACTIVATION_BRIDGE_REMINDER_2_DELAY_MS,
      sessionReminderDelayMs: config.ACTIVATION_SESSION_REMINDER_DELAY_MS,
      batchLimit: config.ACTIVATION_SWEEP_BATCH_LIMIT,
    },
  });

  const openai = new OpenAIClient({
    apiKey: config.OPENAI_API_KEY,
    model: config.OPENAI_TRANSCRIPTION_MODEL,
    pseudonymizationKey: config.PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY,
  });
  console.log(`OpenAI client initialized (model: ${config.OPENAI_TRANSCRIPTION_MODEL})`);

  const githubClient = new GithubClient();
  const googleClient = new GoogleClient();
  const appleClient = new AppleClient({
    teamId: config.APPLE_TEAM_ID,
    keyId: config.APPLE_KEY_ID,
    privateKey: config.APPLE_PRIVATE_KEY,
  });
  const accountDeletionProofService = new AccountDeletionProofService({
    oauthAccountRepo,
    passwordAccountRepo,
    accountDeletionService,
    apple: appleClient,
  });
  const appleNativeVerifier = new AppleNativeVerifier({
    clientId: config.APPLE_CLIENT_ID,
    iosClientId: config.APPLE_IOS_CLIENT_ID,
  });

  const authService = new AuthService({
    tokenService,
    userRepo,
    oauthAccountRepo,
    passwordAccountRepo,
    deviceTokenRepo,
    bridgeService,
    relayConnectionService,
    emailResolver: new OptionalEmailRecipientRepository(dbAccessor),
  });

  // Exactly one async provider is selected at startup; a failed request is
  // never retried against the other provider.
  let transcriptionClient: AsyncTranscriptionClient = openai;
  let transcriptionPublicErrorPolicy = AsyncTranscriptionPublicErrorPolicy.LegacyOpenAiV1;
  if (config.ASYNC_TRANSCRIPTION_PROVIDER === AsyncTranscriptionProvider.Soniox) {
    const { SonioxNodeClient } = await import("@soniox/node");
    // `base_url` is the SDK's highest-precedence endpoint source. `region` alone
    // is NOT sufficient: it resolves below both SONIOX_BASE_DOMAIN and
    // SONIOX_API_BASE_URL, so an environment variable could otherwise redirect
    // audio and the API key away from the selected regional project.
    const sdk: SonioxAsyncSdk = new SonioxNodeClient({
      api_key: config.SONIOX_API_KEY,
      region: config.SONIOX_REGION,
      base_url: SONIOX_REST_URL_BY_REGION[config.SONIOX_REGION],
    });
    transcriptionClient = new SonioxTranscriptionClient({
      sdk,
      model: config.SONIOX_ASYNC_MODEL,
      timeoutMs: config.SONIOX_ASYNC_TIMEOUT_MS,
      cleanupTimeoutMs: config.SONIOX_CLEANUP_TIMEOUT_MS,
      onCleanupFailed: (args) => serverFailureService.recordBackground({ task: BackgroundTask.SonioxCleanup, ...args }),
    });
    transcriptionPublicErrorPolicy = AsyncTranscriptionPublicErrorPolicy.DetailedV1;
    console.log(
      `Soniox async transcription selected (model: ${config.SONIOX_ASYNC_MODEL}, region: ${config.SONIOX_REGION})`,
    );
  }

  const voiceService = new VoiceService({
    transcriptionClient,
    dailyUsageRepo,
    dailyLimitSeconds: config.DAILY_TRANSCRIPTION_LIMIT_SECONDS,
    publicErrorPolicy: transcriptionPublicErrorPolicy,
    onUsageWriteFailed: (args) =>
      serverFailureService.recordBackground({ task: BackgroundTask.TranscriptionUsageWrite, ...args }),
  });

  const realtime = config.REALTIME_TRANSCRIPTION_ENABLED
    ? {
        realtimeService: new RealtimeTranscriptionService({
          realtimeClient: new SonioxRealtimeClient({
            sdk: createSonioxRealtimeSdk({
              ...createSonioxRealtimeSdkOptions({
                apiKey: requireSonioxApiKey(config.SONIOX_API_KEY),
                region: config.SONIOX_REGION,
              }),
            }),
            model: config.SONIOX_REALTIME_MODEL,
            connectTimeoutMs: config.REALTIME_CONNECT_TIMEOUT_MS,
          }),
          dailyUsageRepo,
          onUsageWriteFailed: (args) =>
            serverFailureService.recordBackground({ task: BackgroundTask.TranscriptionUsageWrite, ...args }),
          policy: {
            dailyLimitSeconds: config.DAILY_TRANSCRIPTION_LIMIT_SECONDS,
            maxSessionSeconds: config.REALTIME_SESSION_MAX_SECONDS,
            firstAudioTimeoutMs: config.REALTIME_FIRST_AUDIO_TIMEOUT_MS,
            finishTimeoutMs: config.REALTIME_FINISH_TIMEOUT_MS,
            disposeTimeoutMs: config.REALTIME_DISPOSE_TIMEOUT_MS,
            maxConcurrentSessionsPerUser: config.REALTIME_MAX_CONCURRENT_SESSIONS_PER_USER,
            maxConcurrentSessions: config.REALTIME_MAX_CONCURRENT_SESSIONS,
            audioPaceBurstSeconds: config.REALTIME_AUDIO_PACE_BURST_SECONDS,
          },
        }),
        routePolicy: {
          firstFrameTimeoutMs: config.REALTIME_FIRST_FRAME_TIMEOUT_MS,
          maxTextFrameBytes: MAX_TEXT_BYTES,
          maxAudioFrameBytes: MAX_BINARY_BYTES,
          maxOutboundEventBytes: MAX_REALTIME_EVENT_BYTES,
          outboundBufferMaxBytes: config.REALTIME_OUTBOUND_BUFFER_MAX_BYTES,
        },
      }
    : undefined;

  const sessionMetadataService = new SessionMetadataService({
    openai,
    dailyUsageRepo,
    model: config.OPENAI_METADATA_MODEL,
  });
  const omnioClient = createSonioxInteractionsClient({ apiKey: config.SONIOX_API_KEY, region: config.SONIOX_REGION });
  const voiceOmnio = {
    accessPolicy: new OmnioAccessPolicy({ allowlist: config.OMNIO_ALLOWED_EMAILS, authService }),
    omnioInteractionService: omnioClient
      ? new OmnioInteractionService({
          client: omnioClient,
          voice: config.OMNIO_VOICE,
          pseudonymizationKey: config.PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY,
        })
      : null,
    voiceSummaryService: new VoiceSummaryService({ openai, dailyUsageRepo, model: config.OPENAI_VOICE_SUMMARY_MODEL }),
  };
  console.log(`[Omnio] ${config.OMNIO_ALLOWED_EMAILS.length} allowlisted account(s)`);
  const desktopLinkEmailService = new DesktopLinkEmailService({
    authService,
    dailyUsageRepo,
    sender: new ResendEmailClient({ apiKey: config.RESEND_API_KEY, from: config.TRANSACTIONAL_EMAIL_FROM }),
  });
  const installScriptService = new InstallScriptService();
  const [termsText, privacyText, cookiesText] = await Promise.all([
    readFile(getLegalDocumentUrl(import.meta.url, "terms"), "utf8"),
    readFile(getLegalDocumentUrl(import.meta.url, "privacy"), "utf8"),
    readFile(getLegalDocumentUrl(import.meta.url, "cookies"), "utf8"),
  ]);
  const legalDocumentService = new LegalDocumentService({ termsText, privacyText, cookiesText });

  const app = await buildApp({
    config,
    authService,
    bridgeService,
    tokenService,
    voiceService,
    sessionMetadataService,
    voiceOmnio,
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
    optionalEmail,
    realtime,
    builtAt: readBuiltAt(getBuiltAtUrl(import.meta.url)),
    builtCommit: readCommit(getCommitUrl(import.meta.url)),
  });

  const address = await app.listen({ port: config.PORT, host: "0.0.0.0" });
  console.log(`Server listening at ${address}`);
  activationReminderService.start();
  issueReportService.start();
  accountDeletionService.start();
  void pushInstallations.logDeletePermission({ projectId: config.FCM_SA_JSON.project_id });

  const shutdown = createShutdownHandler({
    app,
    mongo: dbConnector,
    waiters: [pendingAuthStore, accountDeletionProofService, appClientPresenceService],
    readDrainers: [
      appClientPresenceService,
      { drainReleasedReads: () => serverFailureService.drain() },
      { drainReleasedReads: () => signInStepService.drain() },
    ],
    producers: [
      bridgeStateTracker,
      activationReminderService,
      issueReportService,
      // One after the other: a deletion in flight can still start a relay call.
      {
        dispose: async () => {
          await accountDeletionService.dispose();
          await relayConnectionService.dispose();
        },
      },
    ],
    realtimeService: realtime?.realtimeService ?? null,
    exit: (code) => process.exit(code),
  });
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});

function requireSonioxApiKey(apiKey: string | undefined): string {
  if (apiKey === undefined) {
    throw new Error("RealtimeSonioxKeyMissing");
  }
  return apiKey;
}

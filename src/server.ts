import Fastify, { FastifyInstance, LogController } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import jwt from "jsonwebtoken";
import type { OAuthClient } from "./clients/auth/oauth-client.js";
import type { Config } from "./config.js";
import { createClientIpResolver, isLoopbackSocket } from "./lib/client-ip.js";
import { ApiError, safeErrorDetails, safeErrorType } from "./lib/errors.js";
import type { StateStore } from "./lib/state-store.js";
import { createAuthMiddleware } from "./middleware/auth.js";
import { createRealtimeUpgradeRateLimit } from "./middleware/realtime-upgrade-rate-limit.js";
import { createRelayAuthMiddleware } from "./middleware/relay-auth.js";
import { UNKNOWN_COMMIT } from "./lib/build-info.js";
import type { HealthReply, VersionReply } from "./models/api.js";
import type { DeviceTokenRepository } from "./repositories/device-token-repo.js";
import type { ActivationService } from "./services/activation-service.js";
import type { AuthService } from "./services/auth-service.js";
import type { BridgeService } from "./services/bridge-service.js";
import type { NotificationService } from "./services/notification-service.js";
import type { TokenService } from "./services/token-service.js";
import type { VoiceService } from "./services/voice-service.js";
import type { SessionMetadataService } from "./services/session-metadata-service.js";
import type { DesktopLinkEmailService } from "./services/desktop-link-email-service.js";
import type { InstallScriptService } from "./services/install-script-service.js";
import type { LegalDocumentService } from "./services/legal-document-service.js";
import type { AppleNativeVerifier } from "./services/apple-native-verifier.js";
import type { PendingAuthStore } from "./services/pending-auth-store.js";
import type { AppClientPresenceService } from "./services/app-client-presence-service.js";
import type { ProductAnalyticsEventService } from "./services/product-analytics-event-service.js";
import type { ProductAnalyticsPreferenceService } from "./services/product-analytics-preference-service.js";
import type { SettingsService } from "./services/settings-service.js";
import type { FeedbackService } from "./services/feedback-service.js";
import type { DeviceKeyService } from "./services/device-key-service.js";
import { ServerFailureErrorType } from "./models/server-failure.js";
import { type ServerFailureService, toServerFailureErrorType } from "./services/server-failure-service.js";
import type { SignInStepService } from "./services/sign-in-step-service.js";
import type { AccountDeletionProofService } from "./services/account-deletion-proof-service.js";
import type { AccountDeletionService } from "./services/account-deletion-service.js";
import type { IssueReportService } from "./services/issue-report-service.js";
import type { OptionalEmailRouteServices } from "./optional-email-composition.js";
import { installRoutes } from "./routes/install.js";
import { legalRoutes } from "./routes/legal.js";
import { tokenRoutes } from "./routes/token.js";
import { accountDeletionRoutes } from "./routes/auth/account-deletion.js";
import { appleRoutes } from "./routes/auth/apple.js";
import { appleNativeRoutes } from "./routes/auth/apple-native.js";
import { passwordRoutes } from "./routes/auth/email.js";
import { githubRoutes } from "./routes/auth/github.js";
import { googleRoutes } from "./routes/auth/google.js";
import { voiceRoutes } from "./routes/voice.js";
import { notificationRoutes } from "./routes/notifications.js";
import { bridgeRoutes } from "./routes/bridges.js";
import { sessionRoutes } from "./routes/sessions.js";
import { desktopLinkEmailRoutes } from "./routes/desktop-link-email.js";
import { sessionStatusRoutes } from "./routes/auth/session-status.js";
import { appClientRoutes } from "./routes/app-clients.js";
import { productAnalyticsRoutes } from "./routes/product-analytics.js";
import { settingsRoutes } from "./routes/settings/settings.js";
import { feedbackRoutes } from "./routes/feedback.js";
import { keyDirectoryRoutes } from "./routes/key-directory.js";
import { issueReportRoutes } from "./routes/issue-reports.js";
import { serverFailureRoutes } from "./routes/server-failures.js";
import { optionalEmailUnsubscribeRoutes } from "./routes/optional-email-unsubscribe.js";
import { optionalEmailWebhookRoutes } from "./routes/optional-email-webhook.js";
import { voiceRealtimeRoutes, type VoiceRealtimeRouteOptions } from "./routes/voice-realtime.js";
import { voiceOmnioRoutes, type VoiceOmnioServices } from "./routes/voice-omnio.js";
import { MAX_TRANSPORT_PAYLOAD_BYTES } from "./routes/voice-realtime-support.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the error handler; stays `unknown` when a route answers 5xx itself. */
    failureErrorType: ServerFailureErrorType;
  }
}

export type AppServices = {
  config: Config;
  authService: AuthService;
  bridgeService: BridgeService;
  tokenService: TokenService;
  voiceService: VoiceService;
  sessionMetadataService: SessionMetadataService;
  voiceOmnio: VoiceOmnioServices;
  desktopLinkEmailService: DesktopLinkEmailService;
  installScriptService: InstallScriptService;
  legalDocumentService: LegalDocumentService;
  deviceTokenRepo: DeviceTokenRepository;
  appClientPresenceService: AppClientPresenceService;
  settingsService: SettingsService;
  feedbackService: FeedbackService;
  deviceKeyService: DeviceKeyService;
  issueReportService: IssueReportService;
  serverFailureService: ServerFailureService;
  accountDeletionService: AccountDeletionService;
  accountDeletionProofService: AccountDeletionProofService;
  signInStepService: SignInStepService;
  notificationService: NotificationService;
  activationService: ActivationService;
  stateStore: StateStore;
  githubClient: OAuthClient;
  googleClient: OAuthClient;
  appleClient: OAuthClient;
  appleNativeVerifier: AppleNativeVerifier;
  pendingAuthStore: PendingAuthStore;
  productAnalyticsPreferenceService: ProductAnalyticsPreferenceService;
  productAnalyticsEventService: ProductAnalyticsEventService;
  optionalEmail?: OptionalEmailRouteServices;
  realtime?: Omit<VoiceRealtimeRouteOptions, "preAuthRateLimit" | "requireAuth">;
  /** Image build time reported by `GET /version`; null outside a Docker build. */
  builtAt: string | null;
  /** Commit the Docker build resolved from `.git`; null when the build context had none. */
  builtCommit: string | null;
};

export async function buildApp(services: AppServices): Promise<FastifyInstance> {
  const resolveClientIp = createClientIpResolver({
    source: services.config.CLIENT_IP_SOURCE,
    cloudflareIngressCidrs: services.config.CLOUDFLARE_INGRESS_CIDRS,
  });

  const app = Fastify({
    logController: new LogController({ disableRequestLogging: true }),
  });

  await app.register(cors, {
    origin: true,
  });

  // Whether realtime is enabled is defined by whether the composition root
  // built the bundle, and nothing else. It used to be asserted at runtime
  // against the config flag as well, which meant three sources of truth kept in
  // step by a throw. `/voice/capabilities` below reports this same fact, so it
  // can no longer advertise a protocol whose route was never registered.
  const realtimeEnabled = Boolean(services.realtime);

  if (services.realtime) {
    await app.register(websocket, {
      options: { maxPayload: MAX_TRANSPORT_PAYLOAD_BYTES, perMessageDeflate: false },
    });
  }

  await app.register(rateLimit, {
    max: 100,
    timeWindow: "1 minute",
    allowList: (request) => isLoopbackSocket(request),
    keyGenerator: resolveClientIp,
  });

  app.decorateRequest("user", null);

  app.decorateRequest("failureErrorType", ServerFailureErrorType.Unknown);

  // Sees every answer, including a 5xx a route sends without throwing. The
  // route template, never request.url, because URLs carry ids and tokens.
  app.addHook("onResponse", async (request, reply) => {
    if (reply.statusCode < 500) {
      return;
    }

    services.serverFailureService.record({
      route: request.routeOptions.url ? `${request.method} ${request.routeOptions.url}` : "unmatched route",
      status: reply.statusCode,
      errorType: request.failureErrorType,
    });
  });

  app.setErrorHandler((error, request, reply) => {
    request.failureErrorType = toServerFailureErrorType({ error });

    if (error instanceof ApiError) {
      const hasDetail = Boolean(error.debugMessage || error.nestedError);

      if (hasDetail && error.errorCode < 500) {
        // A refused request is normal operation, not a server fault: one plain
        // stdout line, no stack. The route template, never request.url, because
        // some routes carry tokens in their query string.
        console.info(
          `Rejected ${request.method} ${request.routeOptions.url ?? "unmatched route"} with ${error.errorCode}: ` +
            `${error.debugMessage ?? error.message}${describeRejectionCause({ cause: error.nestedError })}`,
        );
      } else if (hasDetail) {
        // Anything but an Error here is a summary our own code wrote for this line, such as validation issues.
        console.error(
          `[${error.name}] ${error.debugMessage ?? error.message}`,
          error.nestedError instanceof Error
            ? safeErrorDetails({ error: error.nestedError })
            : (error.nestedError ?? ""),
        );
      }

      // Sole owner of Retry-After: emitted only from typed error metadata, so
      // routes and provider clients never write this header themselves.
      const { retryAfterSeconds } = error;
      if (typeof retryAfterSeconds === "number" && Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
        reply.header("Retry-After", String(retryAfterSeconds));
      }

      return reply.status(error.errorCode).send({ error: error.message, ...error.responseBody });
    }

    // Fastify framework errors (FST_ERR_CTP_INVALID_MEDIA_TYPE, FST_ERR_VALIDATION,
    // body-too-large, etc.) carry their intended HTTP status on `statusCode`.
    // Without this branch they were collapsed to 500 — masking 415/413/400.
    const fastifyErr = error as { statusCode?: number; message?: string };
    if (typeof fastifyErr.statusCode === "number" && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      return reply.status(fastifyErr.statusCode).send({ error: fastifyErr.message ?? "bad_request" });
    }

    console.error("[UnhandledError]", safeErrorDetails({ error }));
    return reply.status(500).send({ error: "internal_server_error" });
  });

  app.get<{ Reply: HealthReply }>("/health", { config: { rateLimit: false } }, async () => {
    return { status: "ok" };
  });

  // Public like /health and exempt from the limiter for the same reason: the
  // reply is fixed for the life of the process. It carries only the commit and
  // build time, never any other configuration. no-store keeps a proxy from
  // answering for a deploy that has since been replaced.
  const versionReply: VersionReply = {
    commit: services.builtCommit ?? services.config.GIT_COMMIT_SHA ?? UNKNOWN_COMMIT,
    builtAt: services.builtAt,
  };
  app.get<{ Reply: VersionReply }>("/version", { config: { rateLimit: false } }, async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return versionReply;
  });

  // Exempt from the global limiter deliberately. The handler returns a
  // constant, so the exemption costs nothing, while the global limiter keys on
  // client IP: an office, campus, or carrier NAT shares one key, and 100
  // requests a minute across that whole population is reachable. Capability
  // discovery runs before every recording attempt and decides whether voice
  // works at all, so a 429 here does not degrade one caller, it silently drops
  // every client behind that address onto the legacy path. Do not remove this
  // on the reasoning that a public endpoint should not be exempt.
  app.get<{ Reply: { realtime: { enabled: boolean; protocolVersions: [1] } } }>(
    "/voice/capabilities",
    { config: { rateLimit: false } },
    async () => ({
      realtime: { enabled: realtimeEnabled, protocolVersions: [1] },
    }),
  );

  await app.register(installRoutes, {
    installScriptService: services.installScriptService,
  });

  await app.register(legalRoutes, {
    legalDocumentService: services.legalDocumentService,
  });

  if (services.optionalEmail?.unsubscribeService) {
    await app.register(optionalEmailUnsubscribeRoutes, {
      service: services.optionalEmail.unsubscribeService,
    });
  }

  if (services.optionalEmail?.webhook) {
    await app.register(optionalEmailWebhookRoutes, services.optionalEmail.webhook);
  }

  const requireAuth = createAuthMiddleware(services.tokenService, {
    devBypassEnabled: services.config.AUTH_DEV_BYPASS_ENABLED,
  });
  const requireRelayAuth = createRelayAuthMiddleware(services.config.RELAY_WEBHOOK_SECRET);

  if (services.realtime) {
    let realtimeDisposePromise: Promise<void> | null = null;
    await app.register(voiceRealtimeRoutes, {
      ...services.realtime,
      preAuthRateLimit: createRealtimeUpgradeRateLimit({
        maxUpgradesPerMinute: services.config.REALTIME_UPGRADE_MAX_PER_MINUTE,
      }),
      requireAuth,
    });
    // Safety net for closes that bypass the shutdown coordinator (tests,
    // embedded use). It cannot substitute for that ordering: onClose runs
    // after @fastify/websocket's preClose has already closed every client
    // socket, so a terminal frame emitted from here is written to a dead
    // socket. `src/shutdown.ts` disposes realtime before calling app.close(),
    // which leaves this hook awaiting an already-settled disposal.
    app.addHook("onClose", async () => {
      realtimeDisposePromise ??= services.realtime?.realtimeService.dispose() ?? Promise.resolve();
      // A rejected disposal must not reject app.close(): the shutdown
      // coordinator treats a failed drain as degraded but a failed app.close()
      // as fatal, so propagating here would resurrect the exit-1-on-SIGTERM
      // behaviour this deliberately does not have.
      await realtimeDisposePromise.catch((error: unknown) => {
        console.warn("[Server] realtime disposal degraded", { errorType: safeErrorType({ error }) });
      });
    });
  }

  await app.register(tokenRoutes, {
    authService: services.authService,
    bridgeService: services.bridgeService,
    tokenService: services.tokenService,
    requireAuth,
  });
  await app.register(githubRoutes, {
    config: services.config,
    authService: services.authService,
    stateStore: services.stateStore,
    githubClient: services.githubClient,
    pendingAuthStore: services.pendingAuthStore,
    signInStepService: services.signInStepService,
    deletionProofService: services.accountDeletionProofService,
  });
  await app.register(googleRoutes, {
    config: services.config,
    authService: services.authService,
    stateStore: services.stateStore,
    googleClient: services.googleClient,
    pendingAuthStore: services.pendingAuthStore,
    signInStepService: services.signInStepService,
    deletionProofService: services.accountDeletionProofService,
  });
  await app.register(appleRoutes, {
    config: services.config,
    authService: services.authService,
    stateStore: services.stateStore,
    appleClient: services.appleClient,
    pendingAuthStore: services.pendingAuthStore,
    signInStepService: services.signInStepService,
    deletionProofService: services.accountDeletionProofService,
  });
  await app.register(appleNativeRoutes, {
    authService: services.authService,
    appleNativeVerifier: services.appleNativeVerifier,
    config: services.config,
  });
  await app.register(accountDeletionRoutes, {
    config: services.config,
    deletionProofService: services.accountDeletionProofService,
    appleNativeVerifier: services.appleNativeVerifier,
    tokenService: services.tokenService,
    resolveClientIp,
    requireAuth,
  });
  await app.register(passwordRoutes, {
    authService: services.authService,
  });
  await app.register(sessionStatusRoutes, {
    pendingAuthStore: services.pendingAuthStore,
    statusPollTimeoutMs: services.config.PENDING_AUTH_POLL_TIMEOUT_MS,
  });
  await app.register(appClientRoutes, {
    appClientPresenceService: services.appClientPresenceService,
    requireAuth,
  });
  await app.register(productAnalyticsRoutes, {
    productAnalyticsPreferenceService: services.productAnalyticsPreferenceService,
    productAnalyticsEventService: services.productAnalyticsEventService,
    tokenService: services.tokenService,
    resolveClientIp,
    requireAuth,
  });
  await app.register(voiceRoutes, {
    voiceService: services.voiceService,
    requireAuth,
  });
  await app.register(notificationRoutes, {
    config: services.config,
    deviceTokenRepo: services.deviceTokenRepo,
    appClientPresenceService: services.appClientPresenceService,
    notificationService: services.notificationService,
    bridgeService: services.bridgeService,
    activationService: services.activationService,
    requireAuth,
    requireRelayAuth,
  });
  await app.register(bridgeRoutes, {
    bridgeService: services.bridgeService,
    activationService: services.activationService,
    requireAuth,
  });
  await app.register(keyDirectoryRoutes, {
    authService: services.authService,
    bridgeService: services.bridgeService,
    deviceKeyService: services.deviceKeyService,
    requireAuth,
  });
  await app.register(settingsRoutes, {
    settingsService: services.settingsService,
    tokenService: services.tokenService,
    resolveClientIp,
    requireAuth,
  });
  await app.register(feedbackRoutes, {
    feedbackService: services.feedbackService,
    tokenService: services.tokenService,
    resolveClientIp,
    requireAuth,
  });
  await app.register(issueReportRoutes, {
    issueReportService: services.issueReportService,
    tokenService: services.tokenService,
    resolveClientIp,
    requireAuth,
  });
  await app.register(serverFailureRoutes, {
    accountDeletionService: services.accountDeletionService,
    serverFailureService: services.serverFailureService,
    signInStepService: services.signInStepService,
    readerUserIds: services.config.SERVER_FAILURES_READER_USER_IDS,
    requireAuth,
  });
  await app.register(sessionRoutes, {
    sessionMetadataService: services.sessionMetadataService,
    activationService: services.activationService,
    tokenService: services.tokenService,
    resolveClientIp,
    requireAuth,
  });
  await app.register(voiceOmnioRoutes, {
    ...services.voiceOmnio,
    tokenService: services.tokenService,
    resolveClientIp,
    requireAuth,
  });
  await app.register(desktopLinkEmailRoutes, {
    desktopLinkEmailService: services.desktopLinkEmailService,
    requireAuth,
  });

  return app;
}

/**
 * One-line suffix for a refusal's cause. Of an Error only jsonwebtoken's own fixed texts are kept, otherwise its type
 * and code; of zod issues only code and path; any other detail is a summary our own code wrote.
 */
function describeRejectionCause({ cause }: { cause: unknown }): string {
  if (cause === undefined || cause === null) {
    return "";
  }

  if (cause instanceof jwt.JsonWebTokenError) {
    return ` (${cause.message})`;
  }

  if (cause instanceof Error) {
    const { errorType, code } = safeErrorDetails({ error: cause });
    return ` (${code === undefined ? errorType : `${errorType} ${code}`})`;
  }

  if (Array.isArray(cause)) {
    return ` (${JSON.stringify(cause, ["code", "path"])})`;
  }

  return ` (${JSON.stringify(cause)})`;
}

import { z } from "zod";
import { AsyncTranscriptionProvider, SonioxRegion } from "./types/transcription.js";
import { clientIpSourceSchema, ClientIpSource, trustedIngressCidrsSchema } from "./types/client-ip.js";
import { productAnalyticsPseudonymizationKeySchema } from "./types/product-analytics.js";
import { isValidResendWebhookSigningSecret } from "./services/resend-webhook-verifier.js";
import { OPTIONAL_EMAIL_MAX_DAILY_CAP, OptionalEmailRecipientBasis } from "./types/optional-email.js";
import { parseCommitId } from "./lib/build-info.js";
import { OAuthProviderName } from "./types/oauth.js";
import { type OmnioAllowlistEntry, OmnioAllowlistEntryKind } from "./types/omnio.js";

const appleConfigSchema = z.object({
  APPLE_CLIENT_ID: z.string().min(1, "APPLE_CLIENT_ID is required"),
  APPLE_IOS_CLIENT_ID: z.string().min(1, "APPLE_IOS_CLIENT_ID is required"),
  APPLE_TEAM_ID: z.string().min(1, "APPLE_TEAM_ID is required"),
  APPLE_KEY_ID: z.string().min(1, "APPLE_KEY_ID is required"),
  APPLE_PRIVATE_KEY: z.string().min(1, "APPLE_PRIVATE_KEY is required"),
});

const githubAllowlistEntryPattern = new RegExp(`^${OAuthProviderName.Github}:(\\d+)$`);

// One trimmed, lowercased OMNIO_ALLOWED_EMAILS entry: an email or `github:<numeric id>`.
const omnioAllowlistEntrySchema = z.string().transform((entry, ctx): OmnioAllowlistEntry => {
  const githubUserId = githubAllowlistEntryPattern.exec(entry)?.[1];
  if (githubUserId !== undefined) {
    return { kind: OmnioAllowlistEntryKind.GithubAccount, githubUserId };
  }
  if (z.email().safeParse(entry).success) {
    return { kind: OmnioAllowlistEntryKind.Email, email: entry };
  }
  ctx.addIssue({ code: "custom", message: "OMNIO_ALLOWED_EMAILS entries must be emails or github:<numeric id>" });
  return z.NEVER;
});

const baseConfigSchema = z.object({
  PORT: z.coerce.number().default(3001),
  // Left unconstrained on purpose: deployments using values like "staging" must
  // still boot. It only gates AUTH_DEV_BYPASS_ENABLED below.
  NODE_ENV: z.string().optional(),
  // Skips JWT verification and serves every request as a fixed local user.
  // The refinement below keeps it unreachable outside NODE_ENV=development.
  AUTH_DEV_BYPASS_ENABLED: z
    .union([z.literal("true"), z.literal("false"), z.literal("1"), z.literal("0")])
    .optional()
    .transform((v) => v === "true" || v === "1"),
  // Public base URL of this auth service. Used to construct the redirect_uri
  // passed to OAuth providers (GitHub/Google/Apple) in the pending-confirmation
  // flow. MUST EXACTLY match the URI registered in each provider's OAuth app
  // config — mismatches cause `redirect_uri_mismatch` at the provider before
  // any code reaches us. The default targets production; staging/dev should
  // override explicitly via env.
  AUTH_BASE_URL: z.string().url().default("https://api.sesori.com"),
  // Maximum concurrent pending OAuth sessions held in-memory by
  // `PendingAuthStore`. Each entry is ~1 KB; default 10k ≈ 10 MB worst case.
  // Raise only if traffic warrants it AND single-instance memory allows.
  PENDING_AUTH_MAX_SESSIONS: z.coerce.number().int().positive().default(10_000),
  // Max long-poll duration on `GET /auth/session/status`. Lower values reduce
  // FD pressure under load; higher values reduce client-side reconnects.
  PENDING_AUTH_POLL_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),
  JWT_PRIVATE_KEY: z.string().min(1, "JWT_PRIVATE_KEY is required"),
  JWT_PUBLIC_KEY: z.string().min(1, "JWT_PUBLIC_KEY is required"),
  GITHUB_CLIENT_ID: z.string().min(1, "GITHUB_CLIENT_ID is required"),
  GITHUB_CLIENT_SECRET: z.string().min(1, "GITHUB_CLIENT_SECRET is required"),
  GOOGLE_CLIENT_ID: z.string().min(1, "GOOGLE_CLIENT_ID is required"),
  GOOGLE_CLIENT_SECRET: z.string().min(1, "GOOGLE_CLIENT_SECRET is required"),
  ...appleConfigSchema.shape,
  ALLOWED_REDIRECT_URIS: z
    .string()
    .transform((value) => value.split(","))
    .pipe(z.array(z.string().min(1)).min(1)),
  RELAY_URL: z.url({ protocol: /^wss?$/, error: "RELAY_URL must be a ws:// or wss:// URL" }),
  // Dedicated GitHub App with only `issues: write` on the private triage repo
  // that POST /issue-reports mirrors into. Not the Sesori Bot app.
  ISSUE_REPORTS_GITHUB_APP_ID: z.string().regex(/^\d+$/, "ISSUE_REPORTS_GITHUB_APP_ID must be numeric"),
  ISSUE_REPORTS_GITHUB_APP_PRIVATE_KEY: z.string().min(1, "ISSUE_REPORTS_GITHUB_APP_PRIVATE_KEY is required"),
  ISSUE_REPORTS_GITHUB_INSTALLATION_ID: z
    .string()
    .regex(/^\d+$/, "ISSUE_REPORTS_GITHUB_INSTALLATION_ID must be numeric"),
  ISSUE_REPORTS_GITHUB_REPO: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "ISSUE_REPORTS_GITHUB_REPO must be owner/name"),
  // Shared with the relay: it authenticates its reports to /internal/* and our
  // calls to the relay's own /internal/* endpoints.
  RELAY_WEBHOOK_SECRET: z.string().min(1, "RELAY_WEBHOOK_SECRET is required"),
  // Fallback commit for `GET /version` when the image carries none, such as
  // a build context without `.git`; the Docker build normally supplies it.
  // Anything that is not a hex commit id, including an unresolved binding,
  // resolves to undefined so the endpoint reports "unknown" instead of
  // failing startup over a diagnostic value. A rejected non-empty value is
  // logged (without echoing it) so a broken binding shows up in deploy logs.
  GIT_COMMIT_SHA: z
    .string()
    .optional()
    .transform((value) => {
      if (!value?.trim()) {
        return undefined;
      }

      const commit = parseCommitId(value);
      if (!commit) {
        console.warn('[Config] GIT_COMMIT_SHA is set but is not a hex commit id; GET /version reports "unknown"');
        return undefined;
      }

      return commit;
    }),
  CLIENT_IP_SOURCE: clientIpSourceSchema.default(ClientIpSource.Socket),
  CLOUDFLARE_INGRESS_CIDRS: trustedIngressCidrsSchema,
  PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY: productAnalyticsPseudonymizationKeySchema,
  // Transition gate for per-device notification filtering. Default false so the
  // shipped client, which does not send deviceId yet, keeps registering its push
  // token. Flipping this before clients roll over returns 400 on every token
  // registration, which removes those users from push entirely rather than
  // merely leaving them unfiltered.
  AUTH_REQUIRE_DEVICE_ID_IN_TOKEN_REGISTRATION: z
    .union([z.literal("true"), z.literal("false"), z.literal("1"), z.literal("0")])
    .optional()
    .transform((v) => v === "true" || v === "1"),
  ACTIVATION_REMINDERS_ENABLED: z
    .union([z.literal("true"), z.literal("false"), z.literal("1"), z.literal("0")])
    .optional()
    .transform((v) => v === "true" || v === "1"),
  // Node clamps larger timer delays to 1 ms, which would turn a bad value into
  // a near-continuous sweep.
  ACTIVATION_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().max(2_147_483_647).default(900_000),
  ACTIVATION_BRIDGE_REMINDER_1_DELAY_MS: z.coerce.number().int().positive().default(7_200_000),
  ACTIVATION_BRIDGE_REMINDER_2_DELAY_MS: z.coerce.number().int().positive().default(86_400_000),
  ACTIVATION_SESSION_REMINDER_DELAY_MS: z.coerce.number().int().positive().default(86_400_000),
  ACTIVATION_SWEEP_BATCH_LIMIT: z.coerce.number().int().positive().default(100),
  OPTIONAL_EMAIL_SENDING_ENABLED: z
    .union([z.literal("true"), z.literal("false"), z.literal("1"), z.literal("0")])
    .optional()
    .transform((value) => value === "true" || value === "1"),
  OPTIONAL_EMAIL_RECIPIENT_BASIS: z
    .nativeEnum(OptionalEmailRecipientBasis)
    .default(OptionalEmailRecipientBasis.Unapproved),
  OPTIONAL_EMAIL_DAILY_CAP: z.coerce
    .number()
    .int()
    .positive()
    .max(OPTIONAL_EMAIL_MAX_DAILY_CAP)
    .default(OPTIONAL_EMAIL_MAX_DAILY_CAP),
  RESEND_WEBHOOK_SECRET: z
    .string()
    .refine(isValidResendWebhookSigningSecret, "RESEND_WEBHOOK_SECRET must be a valid Svix signing secret")
    .optional(),
  OPTIONAL_EMAIL_UNSUBSCRIBE_SIGNING_SECRET: z
    .string()
    .refine(
      (value) => Buffer.byteLength(value, "utf8") >= 32,
      "OPTIONAL_EMAIL_UNSUBSCRIBE_SIGNING_SECRET must be at least 32 bytes",
    )
    .optional(),
  // Resend sends transactional email the user asked for (the desktop link).
  // The from address must be on a domain verified in the same Resend account.
  RESEND_API_KEY: z.string().min(1, "RESEND_API_KEY is required"),
  TRANSACTIONAL_EMAIL_FROM: z
    .string()
    .regex(/@/, "TRANSACTIONAL_EMAIL_FROM must be an address, optionally as 'Name <address>'"),
  OPENAI_API_KEY: z.string().min(1, "OPENAI_API_KEY is required"),
  OPENAI_TRANSCRIPTION_MODEL: z.string().min(1).default("gpt-transcribe"),
  OPENAI_METADATA_MODEL: z.string().min(1).default("gpt-6-luna"),
  OPENAI_VOICE_SUMMARY_MODEL: z.string().min(1).default("gpt-6-luna"),
  // Accounts allowed to use the Omnio voice test (plan voice-omnio, D11): a comma list of account emails, matched
  // case-insensitively, and `github:<numeric id>` entries for GitHub accounts without a public email. Any other entry
  // fails config load, blank ones included. Required so a deploy states it explicitly; exactly "" means nobody.
  OMNIO_ALLOWED_EMAILS: z
    .string()
    .transform((value) => (value === "" ? [] : value.split(",").map((entry) => entry.trim().toLowerCase())))
    .pipe(z.array(omnioAllowlistEntrySchema)),
  // Accounts allowed to read GET /auth/server-failures: a comma list of user ids.
  SERVER_FAILURES_READER_USER_IDS: z
    .string()
    .transform((value) => value.split(",").map((entry) => entry.trim()))
    .pipe(
      z.array(z.string().regex(/^[0-9a-f]{24}$/, "SERVER_FAILURES_READER_USER_IDS must be a comma list of user ids")),
    ),
  // A voice id from Soniox `GET /v1/interaction-models` for omnio-v1.
  OMNIO_VOICE: z.string().min(1).max(128).default("Emma"),
  FCM_SA_JSON: z
    .string()
    .min(1, "FCM_SA_JSON is required")
    .transform((val) => JSON.parse(Buffer.from(val, "base64").toString("utf-8")))
    .pipe(
      z.object({
        type: z.literal("service_account"),
        project_id: z.string().min(1),
        private_key_id: z.string().min(1),
        private_key: z.string().startsWith("-----BEGIN"),
        client_email: z.string().email(),
        client_id: z.string().min(1),
        auth_uri: z.string().url(),
        token_uri: z.string().url(),
        auth_provider_x509_cert_url: z.string().url(),
        client_x509_cert_url: z.string().url(),
        universe_domain: z.string().min(1),
      }),
    ),

  ASYNC_TRANSCRIPTION_PROVIDER: z.nativeEnum(AsyncTranscriptionProvider).default(AsyncTranscriptionProvider.OpenAI),
  SONIOX_API_KEY: z.string().min(1).optional(),
  SONIOX_REGION: z.nativeEnum(SonioxRegion).default(SonioxRegion.Us),
  SONIOX_ASYNC_MODEL: z.string().min(1).default("stt-async-v6"),
  SONIOX_ASYNC_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(110_000).default(100_000),
  SONIOX_CLEANUP_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(30_000).default(10_000),
  SONIOX_REALTIME_MODEL: z.string().min(1).default("stt-rt-v6"),
  // NOT a setting. Declared only so the refinement below can hard-fail startup:
  // the SDK reads this variable itself, and it outranks `region` when deriving
  // every default service URL. See the refinement for why it is rejected while
  // its siblings are not.
  SONIOX_BASE_DOMAIN: z.string().optional(),
  REALTIME_TRANSCRIPTION_ENABLED: z
    .union([z.literal("true"), z.literal("false"), z.literal("1"), z.literal("0")])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === "true" || v === "1")),
  REALTIME_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(30_000).default(10_000),
  REALTIME_FINISH_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(30_000).default(10_000),
  REALTIME_DISPOSE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(20_000).default(15_000),
  REALTIME_SESSION_MAX_SECONDS: z.coerce.number().int().min(1).max(900).default(900),
  REALTIME_FIRST_FRAME_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(15_000).default(5_000),
  REALTIME_FIRST_AUDIO_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(15_000).default(5_000),
  REALTIME_OUTBOUND_BUFFER_MAX_BYTES: z.coerce.number().int().min(65_536).max(8_388_608).default(1_048_576),
  REALTIME_UPGRADE_MAX_PER_MINUTE: z.coerce.number().int().min(12).max(1_000).default(120),
  REALTIME_MAX_CONCURRENT_SESSIONS_PER_USER: z.coerce.number().int().min(1).max(50).default(3),
  REALTIME_MAX_CONCURRENT_SESSIONS: z.coerce.number().int().min(1).max(10_000).default(200),
  REALTIME_AUDIO_PACE_BURST_SECONDS: z.coerce.number().int().min(1).max(60).default(5),

  // App-wide limits (hardcoded defaults, not sourced from env)
  DAILY_TRANSCRIPTION_LIMIT_SECONDS: z.coerce.number().default(3600),
});

const validatedConfigSchema = baseConfigSchema.superRefine((config, ctx) => {
  if (config.AUTH_DEV_BYPASS_ENABLED && config.NODE_ENV !== "development") {
    ctx.addIssue({
      code: "custom",
      path: ["AUTH_DEV_BYPASS_ENABLED"],
      message: "AUTH_DEV_BYPASS_ENABLED disables authentication and requires NODE_ENV=development",
    });
  }

  if (config.ASYNC_TRANSCRIPTION_PROVIDER === AsyncTranscriptionProvider.Soniox && !config.SONIOX_API_KEY) {
    ctx.addIssue({
      code: "custom",
      path: ["SONIOX_API_KEY"],
      message: "SONIOX_API_KEY is required when ASYNC_TRANSCRIPTION_PROVIDER is soniox",
    });
  }

  // `SONIOX_BASE_DOMAIN` rewrites the base every default Soniox service URL is
  // derived from, so it moves any endpoint we have not pinned explicitly. We
  // pin the two we use (`base_url`, `realtime.ws_base_url`), which is why the
  // narrower `SONIOX_API_BASE_URL` and `SONIOX_WS_URL` are deliberately NOT
  // rejected — an explicit option outranks each of them, and there are tests
  // proving it. Failing startup here keeps that residual surface closed rather
  // than depending on every future SDK call site remembering to pin.
  if (config.SONIOX_BASE_DOMAIN !== undefined) {
    ctx.addIssue({ code: "custom", path: ["SONIOX_BASE_DOMAIN"], message: "SONIOX_BASE_DOMAIN is forbidden" });
  }

  // Explicit realtime enablement needs the key regardless of which async
  // provider is selected. Omitted enablement is resolved from key presence by
  // the transform below, so a deployment without Soniox credentials stays off.
  if (config.REALTIME_TRANSCRIPTION_ENABLED && !config.SONIOX_API_KEY) {
    ctx.addIssue({ code: "custom", path: ["SONIOX_API_KEY"], message: "SONIOX_API_KEY is required for realtime" });
  }

  if (config.REALTIME_MAX_CONCURRENT_SESSIONS_PER_USER > config.REALTIME_MAX_CONCURRENT_SESSIONS) {
    ctx.addIssue({
      code: "custom",
      path: ["REALTIME_MAX_CONCURRENT_SESSIONS_PER_USER"],
      message: "REALTIME_MAX_CONCURRENT_SESSIONS_PER_USER cannot exceed REALTIME_MAX_CONCURRENT_SESSIONS",
    });
  }

  if (
    config.OPTIONAL_EMAIL_SENDING_ENABLED &&
    config.OPTIONAL_EMAIL_RECIPIENT_BASIS !== OptionalEmailRecipientBasis.AccountActivityApproved
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["OPTIONAL_EMAIL_RECIPIENT_BASIS"],
      message: "OPTIONAL_EMAIL_RECIPIENT_BASIS must be explicitly approved before sending",
    });
  }
});

export const configSchema = validatedConfigSchema.transform((config) => ({
  ...config,
  REALTIME_TRANSCRIPTION_ENABLED: config.REALTIME_TRANSCRIPTION_ENABLED ?? config.SONIOX_API_KEY !== undefined,
}));

export type Config = z.infer<typeof configSchema>;

/** Exposed so configuration rules can be asserted without mutating process env. */
export const configSchemaForTest = configSchema;

const sonioxPurgeConfigSchema = z.object({
  SONIOX_API_KEY: z.string().min(1),
  SONIOX_REGION: z.nativeEnum(SonioxRegion).default(SonioxRegion.Us),
});

/**
 * Narrow config for the operator purge script: it reads only the Soniox
 * credentials it needs, never the full web configuration.
 */
export function loadSonioxPurgeConfig(env: NodeJS.ProcessEnv): { apiKey: string; region: SonioxRegion } {
  const result = sonioxPurgeConfigSchema.safeParse(env);
  if (!result.success) {
    throw new Error("SonioxPurgeConfigError");
  }

  return { apiKey: result.data.SONIOX_API_KEY, region: result.data.SONIOX_REGION };
}

let cached: Config | null = null;

export function loadConfig(): Config {
  if (cached) {
    return cached;
  }

  try {
    cached = configSchema.parse(process.env);
    return cached;
  } catch (error) {
    if (error instanceof z.ZodError) {
      const missingVars = error.issues.map((err) => `${err.path.join(".")}: ${err.message}`).join("\n");
      console.error("Configuration validation failed:\n" + missingVars);
      process.exit(1);
    }
    throw error;
  }
}

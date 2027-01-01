import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { configSchema, configSchemaForTest, loadSonioxPurgeConfig } from "../src/config.js";
import { createSonioxRealtimeSdkOptions } from "../src/clients/soniox-realtime-sdk-factory.js";
import { ClientIpSource } from "../src/types/client-ip.js";
import { OmnioAllowlistEntryKind } from "../src/types/omnio.js";
import {
  AsyncTranscriptionProvider,
  SONIOX_REALTIME_WS_URL_BY_REGION,
  SONIOX_REST_URL_BY_REGION,
  SonioxRegion,
} from "../src/types/transcription.js";

const serviceAccount = {
  type: "service_account",
  project_id: "sesori-test",
  private_key_id: "key-id",
  private_key: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n",
  client_email: "test@sesori-test.iam.gserviceaccount.com",
  client_id: "1234567890",
  auth_uri: "https://accounts.google.com/o/oauth2/auth",
  token_uri: "https://oauth2.googleapis.com/token",
  auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
  client_x509_cert_url: "https://www.googleapis.com/robot/v1/metadata/x509/test",
  universe_domain: "googleapis.com",
};

function validEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    MONGODB_URI: "mongodb://localhost:27017/test",
    JWT_PRIVATE_KEY: "private",
    JWT_PUBLIC_KEY: "public",
    GITHUB_CLIENT_ID: "gh-id",
    GITHUB_CLIENT_SECRET: "gh-secret",
    GOOGLE_CLIENT_ID: "goog-id",
    GOOGLE_CLIENT_SECRET: "goog-secret",
    APPLE_CLIENT_ID: "apple-id",
    APPLE_IOS_CLIENT_ID: "apple-ios-id",
    APPLE_TEAM_ID: "apple-team",
    APPLE_KEY_ID: "apple-key",
    APPLE_PRIVATE_KEY: "apple-private",
    ALLOWED_REDIRECT_URIS: "https://api.sesori.com/callback",
    RELAY_URL: "wss://relay.sesori.com",
    RELAY_WEBHOOK_SECRET: "secret",
    ISSUE_REPORTS_GITHUB_APP_ID: "1",
    ISSUE_REPORTS_GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n",
    ISSUE_REPORTS_GITHUB_INSTALLATION_ID: "2",
    ISSUE_REPORTS_GITHUB_REPO: "sesori-ai/issue-reports",
    PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY: Buffer.alloc(32, 7).toString("base64"),
    RESEND_API_KEY: "re_test",
    TRANSACTIONAL_EMAIL_FROM: "Sesori <hello@example.com>",
    OPENAI_API_KEY: "openai-key",
    OMNIO_ALLOWED_EMAILS: "",
    SERVER_FAILURES_READER_USER_IDS: "0123456789abcdef01234567",
    FCM_SA_JSON: Buffer.from(JSON.stringify(serviceAccount), "utf8").toString("base64"),
    ...overrides,
  };
}

describe("loadSonioxPurgeConfig", () => {
  it("returns only the Soniox credentials the operator script needs and defaults to US", () => {
    assert.deepEqual(
      loadSonioxPurgeConfig({
        SONIOX_API_KEY: "test-soniox-key",
        MONGODB_URI: "mongodb://localhost:27017/oauth",
        JWT_PRIVATE_KEY: "must-not-cross-the-cli-boundary",
      }),
      { apiKey: "test-soniox-key", region: "us" },
    );
  });

  it("accepts the explicit EU region", () => {
    assert.deepEqual(loadSonioxPurgeConfig({ SONIOX_API_KEY: "test-soniox-key", SONIOX_REGION: "eu" }), {
      apiKey: "test-soniox-key",
      region: "eu",
    });
  });

  it("rejects a missing or empty key and an unsupported region", () => {
    assert.throws(() => loadSonioxPurgeConfig({}), /SonioxPurgeConfigError/);
    assert.throws(() => loadSonioxPurgeConfig({ SONIOX_API_KEY: "" }), /SonioxPurgeConfigError/);
    assert.throws(() => loadSonioxPurgeConfig({ SONIOX_API_KEY: "k", SONIOX_REGION: "jp" }), /SonioxPurgeConfigError/);
  });
});

describe("relay configuration", () => {
  it("requires a WebSocket URL and the shared secret", () => {
    const { RELAY_WEBHOOK_SECRET: _omitted, ...withoutSecret } = validEnv();
    assert.equal(configSchema.safeParse(validEnv()).success, true);
    assert.equal(configSchema.safeParse(validEnv({ RELAY_URL: "https://relay.sesori.com" })).success, false);
    assert.equal(configSchema.safeParse(validEnv({ RELAY_WEBHOOK_SECRET: "" })).success, false);
    assert.equal(configSchema.safeParse(withoutSecret).success, false);
  });
});

describe("async transcription provider configuration", () => {
  const base = {
    MONGODB_URI: "mongodb://localhost:27017/oauth",
    JWT_PRIVATE_KEY: "key",
    JWT_PUBLIC_KEY: "key",
    GITHUB_CLIENT_ID: "id",
    GITHUB_CLIENT_SECRET: "secret",
    GOOGLE_CLIENT_ID: "id",
    GOOGLE_CLIENT_SECRET: "secret",
    APPLE_CLIENT_ID: "id",
    APPLE_IOS_CLIENT_ID: "id",
    APPLE_TEAM_ID: "team",
    APPLE_KEY_ID: "key",
    APPLE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n",
    ALLOWED_REDIRECT_URIS: "myapp://oauth/callback",
    RELAY_URL: "ws://localhost:8080",
    ISSUE_REPORTS_GITHUB_APP_ID: "1",
    ISSUE_REPORTS_GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n",
    ISSUE_REPORTS_GITHUB_INSTALLATION_ID: "2",
    ISSUE_REPORTS_GITHUB_REPO: "sesori-ai/issue-reports",
    RELAY_WEBHOOK_SECRET: "secret",
    RESEND_API_KEY: "re_test",
    TRANSACTIONAL_EMAIL_FROM: "Sesori <hello@example.com>",
    OPENAI_API_KEY: "key",
    OMNIO_ALLOWED_EMAILS: "",
    SERVER_FAILURES_READER_USER_IDS: "0123456789abcdef01234567",
    PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY: Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"),
    FCM_SA_JSON: Buffer.from(
      JSON.stringify({
        type: "service_account",
        project_id: "p",
        private_key_id: "k",
        private_key: "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n",
        client_email: "a@b.iam.gserviceaccount.com",
        client_id: "1",
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        token_uri: "https://oauth2.googleapis.com/token",
        auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
        client_x509_cert_url: "https://www.googleapis.com/robot/v1/metadata/x509/a",
        universe_domain: "googleapis.com",
      }),
    ).toString("base64"),
  };

  it("defaults to OpenAI and does not require a Soniox key", () => {
    const result = configSchemaForTest.safeParse(base);
    assert.equal(result.success, true);
    assert.equal(result.data?.ASYNC_TRANSCRIPTION_PROVIDER, "openai");
  });

  it("requires the Soniox key only when Soniox is selected", () => {
    const missing = configSchemaForTest.safeParse({ ...base, ASYNC_TRANSCRIPTION_PROVIDER: "soniox" });
    assert.equal(missing.success, false);

    const provided = configSchemaForTest.safeParse({
      ...base,
      ASYNC_TRANSCRIPTION_PROVIDER: "soniox",
      SONIOX_API_KEY: "soniox-key",
    });
    assert.equal(provided.success, true);
    assert.equal(provided.data?.SONIOX_REGION, SonioxRegion.Us);
    assert.equal(provided.data?.SONIOX_ASYNC_MODEL, "stt-async-v6");
  });

  it("accepts the explicit EU region for Soniox", () => {
    const result = configSchemaForTest.safeParse({
      ...base,
      ASYNC_TRANSCRIPTION_PROVIDER: "soniox",
      SONIOX_API_KEY: "soniox-key",
      SONIOX_REGION: "eu",
    });

    assert.equal(result.success, true);
    assert.equal(result.data?.SONIOX_REGION, SonioxRegion.Eu);
  });

  it("rejects an unknown provider, an unsupported region, and out-of-range timeouts", () => {
    assert.equal(configSchemaForTest.safeParse({ ...base, ASYNC_TRANSCRIPTION_PROVIDER: "whisper" }).success, false);
    assert.equal(configSchemaForTest.safeParse({ ...base, SONIOX_REGION: "jp" }).success, false);
    assert.equal(configSchemaForTest.safeParse({ ...base, SONIOX_ASYNC_TIMEOUT_MS: "999" }).success, false);
    assert.equal(configSchemaForTest.safeParse({ ...base, SONIOX_ASYNC_TIMEOUT_MS: "120000" }).success, false);
    assert.equal(configSchemaForTest.safeParse({ ...base, SONIOX_CLEANUP_TIMEOUT_MS: "40000" }).success, false);
  });

  it("ignores hostile realtime websocket endpoint environment in parsed config", () => {
    const result = configSchemaForTest.safeParse({
      ...base,
      REALTIME_TRANSCRIPTION_ENABLED: "true",
      SONIOX_API_KEY: "soniox-key",
      SONIOX_WS_URL: "wss://attacker.example.com/transcribe",
    });

    assert.equal(result.success, true);
    if (!result.success) {
      throw new Error("expected config parse success");
    }

    assert.equal("SONIOX_WS_URL" in result.data, false);
    const sonioxApiKey = result.data.SONIOX_API_KEY;
    if (sonioxApiKey === undefined) {
      throw new Error("expected Soniox API key in parsed config");
    }

    assert.deepEqual(
      createSonioxRealtimeSdkOptions({
        apiKey: sonioxApiKey,
        region: result.data.SONIOX_REGION,
      }).realtime,
      { ws_base_url: SONIOX_REALTIME_WS_URL_BY_REGION[SonioxRegion.Us] },
    );
  });
});

describe("realtime transcription configuration", () => {
  // The sibling `SONIOX_WS_URL` case above proves only that an unknown key is
  // dropped from the parsed config. `SONIOX_BASE_DOMAIN` IS a schema key, so the
  // refinement is the only thing rejecting it — and it is what stops the SDK
  // deriving every unpinned endpoint from an attacker-supplied base.
  it("rejects SONIOX_BASE_DOMAIN whatever its value", () => {
    for (const value of ["attacker.example.com", "eu.soniox.com", ""]) {
      const result = configSchema.safeParse(validEnv({ SONIOX_BASE_DOMAIN: value }));

      assert.equal(result.success, false, `SONIOX_BASE_DOMAIN=${JSON.stringify(value)} must fail startup`);
      assert.ok(result.error?.issues.some((issue) => issue.path.includes("SONIOX_BASE_DOMAIN")));
    }
  });

  it("accepts the baseline environment only while SONIOX_BASE_DOMAIN is absent", () => {
    const result = configSchema.safeParse(validEnv());

    assert.equal(result.success, true);
    assert.equal(result.data?.SONIOX_BASE_DOMAIN, undefined);
  });

  // Realtime always runs on Soniox regardless of the async provider, so the key
  // is required even on the OpenAI default.
  it("requires the Soniox key for realtime on the default OpenAI async provider", () => {
    const missing = configSchema.safeParse(validEnv({ REALTIME_TRANSCRIPTION_ENABLED: "true" }));

    assert.equal(missing.success, false);
    assert.ok(missing.error?.issues.some((issue) => issue.path.includes("SONIOX_API_KEY")));

    const provided = configSchema.safeParse(
      validEnv({ REALTIME_TRANSCRIPTION_ENABLED: "true", SONIOX_API_KEY: "soniox-key" }),
    );

    assert.equal(provided.success, true);
    assert.equal(provided.data?.ASYNC_TRANSCRIPTION_PROVIDER, AsyncTranscriptionProvider.OpenAI);
    assert.equal(provided.data?.REALTIME_TRANSCRIPTION_ENABLED, true);
  });

  it("defaults realtime from Soniox key presence and preserves an explicit opt-out", () => {
    const withoutKey = configSchema.safeParse(validEnv());
    assert.equal(withoutKey.success, true);
    assert.equal(withoutKey.data?.REALTIME_TRANSCRIPTION_ENABLED, false);

    const withKey = configSchema.safeParse(validEnv({ SONIOX_API_KEY: "soniox-key" }));
    assert.equal(withKey.success, true);
    assert.equal(withKey.data?.REALTIME_TRANSCRIPTION_ENABLED, true);

    for (const value of ["false", "0"]) {
      const result = configSchema.safeParse(
        validEnv({ REALTIME_TRANSCRIPTION_ENABLED: value, SONIOX_API_KEY: "soniox-key" }),
      );

      assert.equal(result.success, true, `REALTIME_TRANSCRIPTION_ENABLED=${JSON.stringify(value)} should parse`);
      assert.equal(result.data?.REALTIME_TRANSCRIPTION_ENABLED, false);
    }
  });

  it("rejects realtime enable values that are not an exact boolean literal", () => {
    for (const value of ["TRUE", "True", "yes", "", " true", "2", "on"]) {
      const result = configSchema.safeParse(
        validEnv({ REALTIME_TRANSCRIPTION_ENABLED: value, SONIOX_API_KEY: "soniox-key" }),
      );

      assert.equal(result.success, false, `REALTIME_TRANSCRIPTION_ENABLED=${JSON.stringify(value)} should be rejected`);
      assert.ok(result.error?.issues.some((issue) => issue.path.includes("REALTIME_TRANSCRIPTION_ENABLED")));
    }

    assert.equal(
      configSchema.safeParse(validEnv({ REALTIME_TRANSCRIPTION_ENABLED: "1", SONIOX_API_KEY: "soniox-key" })).data
        ?.REALTIME_TRANSCRIPTION_ENABLED,
      true,
    );
  });

  // A per-user ceiling above the process-wide one is unreachable: admission
  // checks the process ceiling first, so the per-user value would silently never
  // bind and the operator would believe a limit is in force that is not.
  it("refuses a per-user concurrency ceiling above the process-wide ceiling", () => {
    const result = configSchema.safeParse(
      validEnv({
        REALTIME_TRANSCRIPTION_ENABLED: "true",
        SONIOX_API_KEY: "soniox-key",
        REALTIME_MAX_CONCURRENT_SESSIONS_PER_USER: "4",
        REALTIME_MAX_CONCURRENT_SESSIONS: "3",
      }),
    );

    assert.equal(result.success, false);
    assert.ok(result.error?.issues.some((issue) => issue.path.includes("REALTIME_MAX_CONCURRENT_SESSIONS_PER_USER")));
  });

  it("accepts a per-user ceiling equal to or below the process-wide ceiling", () => {
    const equal = configSchema.safeParse(
      validEnv({ REALTIME_MAX_CONCURRENT_SESSIONS_PER_USER: "3", REALTIME_MAX_CONCURRENT_SESSIONS: "3" }),
    );

    assert.equal(equal.success, true);
    assert.equal(equal.data?.REALTIME_MAX_CONCURRENT_SESSIONS_PER_USER, 3);
    assert.equal(equal.data?.REALTIME_MAX_CONCURRENT_SESSIONS, 3);

    const defaults = configSchema.safeParse(validEnv());

    assert.equal(defaults.data?.REALTIME_MAX_CONCURRENT_SESSIONS_PER_USER, 3);
    assert.equal(defaults.data?.REALTIME_MAX_CONCURRENT_SESSIONS, 200);
  });
});

describe("Soniox endpoint pinning", () => {
  it("resolves each region to its explicit REST URL", () => {
    assert.equal(SONIOX_REST_URL_BY_REGION[SonioxRegion.Us], "https://api.soniox.com");
    assert.equal(SONIOX_REST_URL_BY_REGION[SonioxRegion.Eu], "https://api.eu.soniox.com");
  });

  it("outranks SDK environment endpoint overrides", async () => {
    // region alone resolves BELOW SONIOX_BASE_DOMAIN/SONIOX_API_BASE_URL in the
    // SDK, so an env var could otherwise send audio and the key to another host.
    const previous = process.env.SONIOX_API_BASE_URL;
    process.env.SONIOX_API_BASE_URL = "https://redirected.example.com";
    try {
      const { SonioxNodeClient } = await import("@soniox/node");
      const readBaseUrl = (client: unknown): unknown =>
        (client as { files: { http: { baseUrl?: unknown } } }).files.http.baseUrl;

      for (const region of [SonioxRegion.Us, SonioxRegion.Eu]) {
        const unpinned = new SonioxNodeClient({ api_key: "k", region });
        const pinned = new SonioxNodeClient({
          api_key: "k",
          region,
          base_url: SONIOX_REST_URL_BY_REGION[region],
        });

        assert.equal(readBaseUrl(unpinned), "https://redirected.example.com");
        assert.equal(readBaseUrl(pinned), SONIOX_REST_URL_BY_REGION[region]);
      }
    } finally {
      if (previous === undefined) {
        delete process.env.SONIOX_API_BASE_URL;
      } else {
        process.env.SONIOX_API_BASE_URL = previous;
      }
    }
  });

  // The realtime half of the same invariant. `realtime.ws_base_url` is what
  // stops SONIOX_WS_URL redirecting the audio stream, and SONIOX_BASE_DOMAIN
  // would move BOTH derived defaults at once — which is why the config schema
  // refuses it outright rather than relying on every call site pinning a URL.
  it("pins the realtime websocket endpoint above SDK environment overrides", async () => {
    const previous = {
      wsUrl: process.env.SONIOX_WS_URL,
      baseDomain: process.env.SONIOX_BASE_DOMAIN,
    };
    process.env.SONIOX_WS_URL = "wss://redirected.example.com/transcribe";
    process.env.SONIOX_BASE_DOMAIN = "attacker.example.com";
    try {
      const { SonioxNodeClient } = await import("@soniox/node");
      const readWsUrl = (client: unknown): unknown =>
        (client as { realtime: { options: { ws_base_url?: unknown } } }).realtime.options.ws_base_url;
      const readBaseUrl = (client: unknown): unknown =>
        (client as { files: { http: { baseUrl?: unknown } } }).files.http.baseUrl;

      for (const region of [SonioxRegion.Us, SonioxRegion.Eu]) {
        const unpinned = new SonioxNodeClient({ api_key: "k", region });
        const pinned = new SonioxNodeClient(createSonioxRealtimeSdkOptions({ apiKey: "k", region }));

        assert.equal(readWsUrl(unpinned), "wss://redirected.example.com/transcribe");
        assert.equal(readWsUrl(pinned), SONIOX_REALTIME_WS_URL_BY_REGION[region]);

        // SONIOX_BASE_DOMAIN alone reaches the REST host too once no explicit
        // base_url is passed, which is the surface the config refinement closes.
        assert.equal(readBaseUrl(unpinned), "https://api.attacker.example.com");
        assert.equal(readBaseUrl(pinned), SONIOX_REST_URL_BY_REGION[region]);
      }
    } finally {
      restoreEnv("SONIOX_WS_URL", previous.wsUrl);
      restoreEnv("SONIOX_BASE_DOMAIN", previous.baseDomain);
    }
  });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }

  process.env[name] = value;
}

describe("optional email safety ingress configuration", () => {
  it("keeps both public safety routes absent unless their independent secrets are configured", () => {
    const result = configSchema.safeParse(validEnv());

    assert.equal(result.success, true);
    if (!result.success) {
      throw new Error("expected baseline config parse success");
    }

    const config = result.data as Record<string, unknown>;
    assert.equal(config.RESEND_WEBHOOK_SECRET, undefined);
    assert.equal(config.OPTIONAL_EMAIL_UNSUBSCRIBE_SIGNING_SECRET, undefined);
  });

  it("accepts independently configured webhook and unsubscribe signing secrets", () => {
    const webhook = configSchema.safeParse(validEnv({ RESEND_WEBHOOK_SECRET: "whsec_plJ3nmyCDGBKInavdOK15jsl" }));
    const unsubscribe = configSchema.safeParse(validEnv({ OPTIONAL_EMAIL_UNSUBSCRIBE_SIGNING_SECRET: "u".repeat(32) }));

    assert.equal(webhook.success, true);
    assert.equal(webhook.data?.RESEND_WEBHOOK_SECRET, "whsec_plJ3nmyCDGBKInavdOK15jsl");
    assert.equal(unsubscribe.success, true);
    assert.equal(unsubscribe.data?.OPTIONAL_EMAIL_UNSUBSCRIBE_SIGNING_SECRET, "u".repeat(32));
  });

  it("rejects malformed webhook secrets and short unsubscribe secrets", () => {
    for (const secret of ["not-a-svix-secret", "whsec_%%%", "whsec_YQ=="]) {
      const result = configSchema.safeParse(validEnv({ RESEND_WEBHOOK_SECRET: secret }));
      assert.equal(result.success, false, `${secret} must be rejected`);
    }

    const shortUnsubscribe = configSchema.safeParse(
      validEnv({ OPTIONAL_EMAIL_UNSUBSCRIBE_SIGNING_SECRET: "u".repeat(31) }),
    );
    assert.equal(shortUnsubscribe.success, false);
  });
});

describe("optional email eligibility configuration", () => {
  it("defaults sending off with no approved recipient basis and bounded daily headroom", () => {
    const result = configSchema.safeParse(validEnv());

    assert.equal(result.success, true);
    if (!result.success) {
      throw new Error("expected baseline config parse success");
    }

    const config = result.data as Record<string, unknown>;
    assert.equal(config.OPTIONAL_EMAIL_SENDING_ENABLED, false);
    assert.equal(config.OPTIONAL_EMAIL_RECIPIENT_BASIS, "unapproved");
    assert.equal(config.OPTIONAL_EMAIL_DAILY_CAP, 80);
  });

  it("requires an explicitly approved basis whenever sending is enabled", () => {
    const unapproved = configSchema.safeParse(validEnv({ OPTIONAL_EMAIL_SENDING_ENABLED: "true" }));
    assert.equal(unapproved.success, false);
    assert.ok(unapproved.error?.issues.some((issue) => issue.path.includes("OPTIONAL_EMAIL_RECIPIENT_BASIS")));

    const approved = configSchema.safeParse(
      validEnv({
        OPTIONAL_EMAIL_SENDING_ENABLED: "true",
        OPTIONAL_EMAIL_RECIPIENT_BASIS: "account_activity_approved",
      }),
    );
    assert.equal(approved.success, true);
    assert.equal(approved.data?.OPTIONAL_EMAIL_SENDING_ENABLED, true);

    for (const value of ["TRUE", "yes", "", " true", "2"]) {
      assert.equal(configSchema.safeParse(validEnv({ OPTIONAL_EMAIL_SENDING_ENABLED: value })).success, false);
    }
    assert.equal(configSchema.safeParse(validEnv({ OPTIONAL_EMAIL_RECIPIENT_BASIS: "account_email" })).success, false);
    assert.equal(configSchema.safeParse(validEnv({ OPTIONAL_EMAIL_DAILY_CAP: "81" })).success, false);
    assert.equal(configSchema.safeParse(validEnv({ OPTIONAL_EMAIL_DAILY_CAP: "80" })).success, true);
  });
});

describe("configSchema", () => {
  it("accepts the baseline environment", () => {
    assert.equal(configSchema.safeParse(validEnv()).success, true);
  });

  it("leaves GIT_COMMIT_SHA undefined when it is not set", () => {
    const result = configSchema.safeParse(validEnv());

    assert.equal(result.success, true);
    assert.equal(result.data?.GIT_COMMIT_SHA, undefined);
  });

  it("normalizes a bound GIT_COMMIT_SHA", () => {
    const result = configSchema.safeParse(validEnv({ GIT_COMMIT_SHA: " 81B811F0123456789ABCDEF0123456789ABCDEF0\n" }));

    assert.equal(result.success, true);
    assert.equal(result.data?.GIT_COMMIT_SHA, "81b811f0123456789abcdef0123456789abcdef0");
  });

  it("drops a GIT_COMMIT_SHA that is not a commit id instead of failing startup", (t) => {
    t.mock.method(console, "warn", () => {});

    for (const value of ["", "${_self.COMMIT_HASH}", "abc", "not-a-commit-sha"]) {
      const result = configSchema.safeParse(validEnv({ GIT_COMMIT_SHA: value }));

      assert.equal(result.success, true, `startup failed for ${JSON.stringify(value)}`);
      assert.equal(result.data?.GIT_COMMIT_SHA, undefined, `kept ${JSON.stringify(value)}`);
    }
  });

  it("warns once, without echoing the value, when a set GIT_COMMIT_SHA is rejected", (t) => {
    const warn = t.mock.method(console, "warn", () => {});

    configSchema.safeParse(validEnv({ GIT_COMMIT_SHA: "${_self.COMMIT_HASH}" }));

    assert.equal(warn.mock.callCount(), 1);
    assert.equal(String(warn.mock.calls[0]?.arguments[0]).includes("COMMIT_HASH}"), false);
  });

  it("does not warn when GIT_COMMIT_SHA is unset, empty, or a valid commit id", (t) => {
    const warn = t.mock.method(console, "warn", () => {});

    configSchema.safeParse(validEnv());
    configSchema.safeParse(validEnv({ GIT_COMMIT_SHA: "  " }));
    configSchema.safeParse(validEnv({ GIT_COMMIT_SHA: "81b811f" }));

    assert.equal(warn.mock.callCount(), 0);
  });

  it("disables the dev auth bypass by default", () => {
    const result = configSchema.safeParse(validEnv());

    assert.equal(result.success, true);
    assert.equal(result.data?.AUTH_DEV_BYPASS_ENABLED, false);
  });

  it("uses socket client IP resolution by default", () => {
    const result = configSchema.safeParse(validEnv());

    assert.equal(result.success, true);
    assert.equal(result.data?.CLIENT_IP_SOURCE, ClientIpSource.Socket);
  });

  it("accepts Cloudflare client IP resolution with configured ingress CIDRs", () => {
    const result = configSchema.safeParse(
      validEnv({ CLIENT_IP_SOURCE: "cloudflare", CLOUDFLARE_INGRESS_CIDRS: "173.245.48.0/20, 2400:cb00::/32" }),
    );

    assert.equal(result.success, true);
    assert.equal(result.data?.CLIENT_IP_SOURCE, ClientIpSource.Cloudflare);
    assert.deepEqual(result.data?.CLOUDFLARE_INGRESS_CIDRS, ["173.245.48.0/20", "2400:cb00::/32"]);
  });

  it("rejects unknown client IP source values", () => {
    const result = configSchema.safeParse(validEnv({ CLIENT_IP_SOURCE: "trust_proxy" }));

    assert.equal(result.success, false);
    assert.ok(result.error?.issues.some((issue) => issue.path.includes("CLIENT_IP_SOURCE")));
  });

  it("refuses to start when the dev auth bypass is enabled in production", () => {
    const result = configSchema.safeParse(validEnv({ AUTH_DEV_BYPASS_ENABLED: "true", NODE_ENV: "production" }));

    assert.equal(result.success, false);
    assert.ok(result.error?.issues.some((issue) => issue.path.includes("AUTH_DEV_BYPASS_ENABLED")));
  });

  it("refuses to start when the dev auth bypass is enabled without an explicit development env", () => {
    const result = configSchema.safeParse(validEnv({ AUTH_DEV_BYPASS_ENABLED: "true" }));

    assert.equal(result.success, false);
    assert.ok(result.error?.issues.some((issue) => issue.path.includes("AUTH_DEV_BYPASS_ENABLED")));
  });

  // NODE_ENV is deliberately an unconstrained string so deployments using values
  // like "staging" still boot; the gate must therefore match nothing but an
  // exact "development", including case and whitespace variants.
  it("refuses to start on development-like values that are not exactly development", () => {
    for (const nodeEnv of ["Development", "DEVELOPMENT", " development", "development ", "dev"]) {
      const result = configSchema.safeParse(validEnv({ AUTH_DEV_BYPASS_ENABLED: "true", NODE_ENV: nodeEnv }));

      assert.equal(result.success, false, `NODE_ENV=${JSON.stringify(nodeEnv)} must not enable the bypass`);
    }
  });

  it("rejects dev bypass values that are not an exact boolean literal", () => {
    for (const value of ["TRUE", "True", "yes", "", " true", "2"]) {
      const result = configSchema.safeParse(validEnv({ AUTH_DEV_BYPASS_ENABLED: value, NODE_ENV: "development" }));

      assert.equal(result.success, false, `AUTH_DEV_BYPASS_ENABLED=${JSON.stringify(value)} should be rejected`);
    }
  });

  it("parses a Cloudflare ingress list into trimmed entries", () => {
    const result = configSchema.safeParse(
      validEnv({ CLOUDFLARE_INGRESS_CIDRS: " 198.51.100.0/24 , 2001:db8::/32 ,203.0.113.7 " }),
    );

    assert.equal(result.success, true);
    assert.deepEqual(result.data?.CLOUDFLARE_INGRESS_CIDRS, ["198.51.100.0/24", "2001:db8::/32", "203.0.113.7"]);
  });

  it("treats an absent or empty Cloudflare ingress list as unset", () => {
    assert.equal(configSchema.safeParse(validEnv()).data?.CLOUDFLARE_INGRESS_CIDRS, undefined);
    assert.equal(
      configSchema.safeParse(validEnv({ CLOUDFLARE_INGRESS_CIDRS: " , " })).data?.CLOUDFLARE_INGRESS_CIDRS,
      undefined,
    );
  });

  // A malformed entry would otherwise reach @fastify/proxy-addr, which compiles
  // the list when the app boots and throws an opaque ipaddr.js range error.
  it("rejects a Cloudflare ingress list containing anything that is not an IP or CIDR", () => {
    for (const value of [
      "not-an-ip",
      "198.51.100.0/",
      "198.51.100.0/33",
      "2001:db8::/129",
      "198.51.100.0/8/8",
      "198.51.100.0/0x8",
      "198.51.100.0/+8",
      "198.51.100.0/-1",
      "198.51.100.0/ 8",
      "198.51.100.0/08",
      "198.51.100.0,not-an-ip",
      // @fastify/proxy-addr rejects range <= 0, so a zero prefix must not pass
      // config validation and reach proxyaddr.compile at boot.
      "0.0.0.0/0",
      "::/0",
    ]) {
      const result = configSchema.safeParse(validEnv({ CLOUDFLARE_INGRESS_CIDRS: value }));

      assert.equal(result.success, false, `CLOUDFLARE_INGRESS_CIDRS=${JSON.stringify(value)} should be rejected`);
    }
  });

  it("allows the dev auth bypass under an explicit development env", () => {
    const result = configSchema.safeParse(validEnv({ AUTH_DEV_BYPASS_ENABLED: "true", NODE_ENV: "development" }));

    assert.equal(result.success, true);
    assert.equal(result.data?.AUTH_DEV_BYPASS_ENABLED, true);
  });
});

describe("server failure reader configuration", () => {
  it("requires at least one user id", () => {
    const { SERVER_FAILURES_READER_USER_IDS: _readers, ...missing } = validEnv();

    for (const env of [missing, validEnv({ SERVER_FAILURES_READER_USER_IDS: "" })]) {
      const result = configSchemaForTest.safeParse(env);
      assert.deepEqual(result.error?.issues[0]?.path[0], "SERVER_FAILURES_READER_USER_IDS");
    }
  });

  it("reads a comma list of user ids and refuses anything else", () => {
    const [first, second] = ["0123456789abcdef01234567", "89abcdef0123456789abcdef"];
    const result = configSchemaForTest.safeParse(validEnv({ SERVER_FAILURES_READER_USER_IDS: `${first}, ${second}` }));

    assert.deepEqual(result.data?.SERVER_FAILURES_READER_USER_IDS, [first, second]);
    assert.equal(
      configSchemaForTest.safeParse(validEnv({ SERVER_FAILURES_READER_USER_IDS: "me@example.com" })).success,
      false,
    );
  });
});

describe("voice Omnio configuration", () => {
  it("requires the allowlist to be set", () => {
    const { OMNIO_ALLOWED_EMAILS: _allowlist, ...env } = validEnv();

    assert.equal(configSchemaForTest.safeParse(env).success, false);
  });

  it("reads an empty allowlist as nobody", () => {
    const result = configSchemaForTest.safeParse(validEnv());

    assert.equal(result.success, true);
    assert.deepEqual(result.data?.OMNIO_ALLOWED_EMAILS, []);
  });

  it("reads a comma list of emails, trimmed and lowercased", () => {
    const result = configSchemaForTest.safeParse(
      validEnv({ OMNIO_ALLOWED_EMAILS: " Tester@Example.com, second@example.org " }),
    );

    assert.equal(result.success, true);
    assert.deepEqual(result.data?.OMNIO_ALLOWED_EMAILS, [
      { kind: OmnioAllowlistEntryKind.Email, email: "tester@example.com" },
      { kind: OmnioAllowlistEntryKind.Email, email: "second@example.org" },
    ]);
  });

  it("reads a GitHub account by numeric id", () => {
    const result = configSchemaForTest.safeParse(validEnv({ OMNIO_ALLOWED_EMAILS: "github:123" }));

    assert.equal(result.success, true);
    assert.deepEqual(result.data?.OMNIO_ALLOWED_EMAILS, [
      { kind: OmnioAllowlistEntryKind.GithubAccount, githubUserId: "123" },
    ]);
  });

  it("reads a mix of emails and GitHub ids", () => {
    const result = configSchemaForTest.safeParse(
      validEnv({ OMNIO_ALLOWED_EMAILS: "tester@example.com, github:42 ,github:7" }),
    );

    assert.equal(result.success, true);
    assert.deepEqual(result.data?.OMNIO_ALLOWED_EMAILS, [
      { kind: OmnioAllowlistEntryKind.Email, email: "tester@example.com" },
      { kind: OmnioAllowlistEntryKind.GithubAccount, githubUserId: "42" },
      { kind: OmnioAllowlistEntryKind.GithubAccount, githubUserId: "7" },
    ]);
  });

  // Only exactly "" means nobody; any other blank is a malformed list.
  for (const value of [
    " ",
    "  \t ",
    ",",
    "tester@example.com,,github:1",
    "tester@example.com, ,github:1",
    "github:1,",
  ]) {
    it(`rejects the blank entries in ${JSON.stringify(value)}`, () => {
      assert.equal(configSchemaForTest.safeParse(validEnv({ OMNIO_ALLOWED_EMAILS: value })).success, false);
    });
  }

  for (const entry of ["tester", "github:abc", "github:", "github:12a", "gitlab:1", "google:1", "@@@"]) {
    it(`rejects the invalid entry "${entry}"`, () => {
      assert.equal(
        configSchemaForTest.safeParse(validEnv({ OMNIO_ALLOWED_EMAILS: `tester@example.com,${entry}` })).success,
        false,
      );
    });
  }

  it("defaults the voice and the summary model", () => {
    const result = configSchemaForTest.safeParse(validEnv());

    assert.equal(result.data?.OMNIO_VOICE, "Emma");
    assert.equal(result.data?.OPENAI_VOICE_SUMMARY_MODEL, "gpt-6-luna");
  });
});

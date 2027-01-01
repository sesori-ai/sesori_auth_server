import { describe, it, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import OpenAI from "openai";
import { Transcriptions } from "openai/resources/audio/transcriptions";
import { SonioxHttpError } from "@soniox/node";
import { createTestApp, type TestContext } from "../helpers/setup.js";
import type { AsyncTranscriptionClient } from "../../src/clients/async-transcription-client.js";
import { OpenAIClient } from "../../src/clients/openai-client.js";
import { SonioxTranscriptionClient } from "../../src/clients/soniox-transcription-client.js";
import {
  AsyncTranscriptionPublicErrorPolicy,
  TranscriptionFailure,
  TranscriptionFailureReason,
  type TranscriptionRequest,
  type TranscriptionResult,
} from "../../src/types/transcription.js";

const BOUNDARY = "----TestBoundaryVoiceService";

/** Provider stub whose next outcome each test sets. */
class StubTranscriptionClient implements AsyncTranscriptionClient {
  next: ((request: TranscriptionRequest) => Promise<TranscriptionResult>) | null = null;

  async transcribe(request: TranscriptionRequest): Promise<TranscriptionResult> {
    if (!this.next) {
      return { text: "default text", durationSeconds: 1 };
    }
    return this.next(request);
  }
}

function multipart(): { body: Buffer; contentType: string } {
  const body = Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="audio"; filename="a.m4a"\r\n` +
        `Content-Type: audio/m4a\r\n\r\n`,
    ),
    Buffer.from("fake-audio-data-for-testing"),
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
  ]);
  return { body, contentType: `multipart/form-data; boundary=${BOUNDARY}` };
}

describe("VoiceService provider failure mapping", () => {
  let ctx: TestContext;
  let legacyCtx: TestContext;
  const provider = new StubTranscriptionClient();

  before(async () => {
    ctx = await createTestApp({
      asyncTranscriptionClient: provider,
      asyncTranscriptionPublicErrorPolicy: AsyncTranscriptionPublicErrorPolicy.DetailedV1,
    });
    legacyCtx = await createTestApp({
      asyncTranscriptionClient: provider,
      asyncTranscriptionPublicErrorPolicy: AsyncTranscriptionPublicErrorPolicy.LegacyOpenAiV1,
    });
  });

  after(async () => {
    await legacyCtx.cleanup();
    await ctx.cleanup();
  });

  beforeEach(() => {
    provider.next = null;
    provider.lastTerms = null;
  });

  async function post(args: { accessToken: string; context?: TestContext; acceptLanguage?: string }) {
    const { body, contentType } = multipart();
    return (args.context ?? ctx).app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${args.accessToken}`,
        "content-type": contentType,
        ...(args.acceptLanguage ? { "accept-language": args.acceptLanguage } : {}),
      },
      payload: body,
    });
  }

  // The expected Retry-After is the exact header value, not just its presence:
  // a capacity rejection the provider did not quantify uses a deliberately
  // longer cadence than a generic transient failure.
  const cases: [TranscriptionFailureReason, number, string, boolean, string | undefined][] = [
    [TranscriptionFailureReason.InvalidInput, 400, "bad_request", false, undefined],
    [TranscriptionFailureReason.UnusableAudio, 502, "transcription_provider_error", false, undefined],
    [TranscriptionFailureReason.QuotaExhausted, 503, "transcription_unavailable", false, undefined],
    [TranscriptionFailureReason.Capacity, 503, "transcription_unavailable", true, "5"],
    [TranscriptionFailureReason.Unavailable, 503, "transcription_unavailable", true, "1"],
    [TranscriptionFailureReason.Timeout, 504, "transcription_timeout", true, "1"],
    [TranscriptionFailureReason.ProviderRejected, 500, "transcription_configuration_error", false, undefined],
    [TranscriptionFailureReason.MalformedOutput, 502, "transcription_provider_error", true, "1"],
    [TranscriptionFailureReason.Internal, 500, "internal_server_error", false, undefined],
  ];

  for (const [reason, status, errorCode, retryable, expectedRetryAfter] of cases) {
    it(`maps ${reason} to HTTP ${status} ${errorCode}`, async () => {
      const user = await ctx.createUser();
      provider.next = async () => {
        throw new TranscriptionFailure(reason);
      };

      const res = await post({ accessToken: user.accessToken });

      assert.equal(res.statusCode, status);
      assert.deepEqual(res.json(), { error: errorCode, retryable });
      assert.equal(res.headers["retry-after"], expectedRetryAfter, `Retry-After for ${reason}`);
    });
  }

  for (const [reason, , , retryable] of cases) {
    it(`preserves the legacy OpenAI HTTP contract for ${reason}`, async () => {
      const user = await legacyCtx.createUser();
      provider.next = async () => {
        throw new TranscriptionFailure(reason);
      };

      const res = await post({ accessToken: user.accessToken, context: legacyCtx });

      assert.equal(res.statusCode, 500);
      assert.deepEqual(res.json(), { error: "internal_server_error", retryable });
      assert.equal(res.headers["retry-after"], undefined);
    });
  }

  for (const [name, context] of [
    ["detailed", () => ctx],
    ["legacy", () => legacyCtx],
  ] as const) {
    it(`maps an unexpected ${name} provider error to terminal internal failure`, async () => {
      const target = context();
      const user = await target.createUser();
      provider.next = async () => {
        throw new Error("unexpected provider failure");
      };

      const res = await post({ accessToken: user.accessToken, context: target });

      assert.equal(res.statusCode, 500);
      assert.deepEqual(res.json(), { error: "internal_server_error", retryable: false });
      assert.equal(res.headers["retry-after"], undefined);
    });
  }

  it("answers a still-connected caller when cancellation surfaces from the provider", async () => {
    const user = await ctx.createUser();
    // An SDK-internal abort can raise `cancelled` while the client is still
    // connected. Hijacking then would leak the socket, so a response is owed.
    provider.next = async () => {
      throw new TranscriptionFailure(TranscriptionFailureReason.Cancelled);
    };

    const res = await post({ accessToken: user.accessToken });

    assert.equal(res.statusCode, 400);
    assert.equal(res.json<{ error: string }>().error, "bad_request");

    // Cancellation is the caller's own doing, so it is explicitly terminal
    // and has no cooldown.
    assert.equal(res.json<{ retryable?: boolean }>().retryable, false);
    assert.equal(res.headers["retry-after"], undefined);
  });

  it("keeps connected cancellation terminal under the legacy policy", async () => {
    const user = await legacyCtx.createUser();
    provider.next = async () => {
      throw new TranscriptionFailure(TranscriptionFailureReason.Cancelled);
    };

    const res = await post({ accessToken: user.accessToken, context: legacyCtx });

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: "bad_request", retryable: false });
    assert.equal(res.headers["retry-after"], undefined);
  });

  it("writes a provider-stated cooldown into Retry-After", async () => {
    const user = await ctx.createUser();
    provider.next = async () => {
      throw new TranscriptionFailure(TranscriptionFailureReason.Capacity, { retryAfterSeconds: 42 });
    };

    const res = await post({ accessToken: user.accessToken });

    assert.equal(res.statusCode, 503);
    assert.equal(res.headers["retry-after"], "42");
  });

  // Each SDK's own error, with a language and spoken words in every place that takes provider text.
  const providerText = "Unsupported locale 'uk' after 'spoken words'";
  const requestId = "req_0123456789abcdef";
  const openAiError = (status: number): Error => {
    const headers = new Headers({ "x-request-id": requestId, "content-language": "uk" });
    const error = OpenAI.APIError.generate(
      status,
      { error: { message: providerText, param: "uk" } },
      undefined,
      headers,
    );
    return Object.assign(error, { cause: new Error(providerText) });
  };
  const sonioxError = (statusCode: number): Error =>
    new SonioxHttpError({
      code: "http_error",
      url: "https://api.soniox.com/v1/transcriptions?language=uk",
      method: "POST",
      statusCode,
      message: providerText,
      headers: { "content-language": "uk" },
      bodyText: JSON.stringify({ message: providerText, request_id: requestId }),
      cause: new Error(providerText),
    });
  const openAiClient = (answer: (languages: string[]) => string): AsyncTranscriptionClient => {
    mock.method(Transcriptions.prototype, "create", async (body: { languages: string[] }) => ({
      text: answer(body.languages),
    }));
    return new OpenAIClient({ apiKey: "test-key", model: "gpt-transcribe", pseudonymizationKey: Buffer.alloc(32, 7) });
  };
  const sonioxClient = (answer: (languages: string[]) => string): AsyncTranscriptionClient => {
    let text = "";
    return new SonioxTranscriptionClient({
      sdk: {
        files: { upload: async () => ({ id: "file_1" }), delete: async () => {} },
        stt: {
          create: async (options) => {
            text = answer(options.language_hints ?? []);
            return { id: "tr_1", status: "queued" };
          },
          wait: async () => ({ id: "tr_1", status: "completed", audio_duration_ms: 1000 }),
          getTranscript: async () => ({ text }),
          delete: async () => {},
        },
      },
      model: "stt-async-v6",
      timeoutMs: 5_000,
      cleanupTimeoutMs: 1_000,
      onCleanupFailed: () => {},
    });
  };

  for (const [name, createClient, createError] of [
    ["openai", openAiClient, openAiError],
    ["soniox", sonioxClient, sonioxError],
  ] as const) {
    it(`retries a recording ${name} refuses once in English, and keeps nothing the provider wrote`, async () => {
      const user = await ctx.createUser();
      const logged: string[] = [];
      for (const method of ["log", "info", "warn", "error"] as const) {
        mock.method(console, method, (...args: unknown[]) => {
          logged.push(inspect(args, { depth: null, showHidden: true }));
        });
      }
      const attempts: string[][] = [];
      let status = 0;
      let englishFails = false;
      const client = createClient((languages) => {
        attempts.push(languages);
        if (languages.length > 1 || englishFails) {
          throw createError(status);
        }
        return "recognised in English";
      });
      const thrown: unknown[] = [];
      provider.next = async (request) => {
        try {
          return await client.transcribe(request);
        } catch (error) {
          thrown.push(error);
          throw error;
        }
      };
      const send = async (args: { status: number; englishFails: boolean }) => {
        ({ status, englishFails } = args);
        attempts.length = 0;
        return post({ accessToken: user.accessToken, acceptLanguage: "uk-UA" });
      };

      const replies: string[] = [];
      for (status of [400, 422]) {
        const saved = await send({ status, englishFails: false });
        assert.equal(saved.json().text, "recognised in English");
        assert.deepEqual(attempts, [["en", "uk"], ["en"]]);
        const refused = await send({ status, englishFails: true });
        assert.equal(refused.statusCode, 400);
        assert.deepEqual(attempts, [["en", "uk"], ["en"]]);
        replies.push(saved.body, refused.body);
      }
      const failed = await send({ status: 500, englishFails: true });
      assert.equal(failed.statusCode, 503);
      assert.deepEqual(attempts, [["en", "uk"]]);
      mock.restoreAll();

      const output = logged.join("\n");
      assert.equal(output.match(/languages refused, retried in English/g)?.length, 4);
      assert.match(output, new RegExp(`provider: '${name}'`));
      assert.match(output, /status: 500/);
      assert.match(output, new RegExp(requestId));
      const kept = inspect(thrown, { depth: null, showHidden: true });
      assert.doesNotMatch(output + kept + replies.join() + failed.body, /\buk\b|locale|spoken words/);
    });
  }

  it("caps an implausible provider cooldown instead of stalling the caller", async () => {
    const user = await ctx.createUser();
    provider.next = async () => {
      throw new TranscriptionFailure(TranscriptionFailureReason.Capacity, { retryAfterSeconds: 86_400 });
    };

    const res = await post({ accessToken: user.accessToken });

    assert.equal(res.headers["retry-after"], "300");
  });

  it("keeps the daily quota rejection distinct from provider capacity", async () => {
    const user = await ctx.createUser();
    provider.next = async () => ({ text: "ok", durationSeconds: 3_600 });

    assert.equal((await post({ accessToken: user.accessToken })).statusCode, 200);
    const exhausted = await post({ accessToken: user.accessToken });

    assert.equal(exhausted.statusCode, 429);
    assert.deepEqual(exhausted.json(), {
      error: "quota_exceeded",
      service: "transcription",
      retryable: false,
    });
    assert.equal(exhausted.headers["retry-after"], undefined);
  });
});

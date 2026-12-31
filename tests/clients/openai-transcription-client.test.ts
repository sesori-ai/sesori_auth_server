import assert from "node:assert/strict";
import { inspect } from "node:util";
import { describe, it } from "node:test";
import { Transcriptions } from "openai/resources/audio/transcriptions";
import { Completions } from "openai/resources/chat/completions";
import { OpenAIClient } from "../../src/clients/openai-client.js";
import { providerUserReferenceFor } from "../../src/lib/provider-user-reference.js";
import {
  SPEECH_PRODUCT_NAMES,
  TranscriptionFailure,
  TranscriptionFailureReason,
} from "../../src/types/transcription.js";

type RequestOverrides = {
  readonly audio?: Buffer;
  readonly filename?: string;
  readonly mimeType?: string;
  readonly signal?: AbortSignal;
};

function request(overrides: RequestOverrides = {}) {
  return {
    audio: overrides.audio ?? Buffer.from("fake-audio"),
    filename: overrides.filename ?? "voice.m4a",
    mimeType: overrides.mimeType ?? "audio/m4a",
    languages: ["en", "ro"],
    ...(overrides.signal ? { signal: overrides.signal } : {}),
  };
}

function createPcmWav(durationSeconds: number): Buffer {
  const sampleRate = 8_000;
  const bytesPerSample = 2;
  const dataSize = Math.round(durationSeconds * sampleRate) * bytesPerSample;
  const wav = Buffer.alloc(44 + dataSize);

  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * bytesPerSample, 28);
  wav.writeUInt16LE(bytesPerSample, 32);
  wav.writeUInt16LE(bytesPerSample * 8, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(dataSize, 40);

  return wav;
}

async function expectReason(run: () => Promise<unknown>, reason: TranscriptionFailureReason): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof TranscriptionFailure, `expected TranscriptionFailure, got ${String(error)}`);
    assert.equal(error.reason, reason);
    return true;
  });
}

describe("OpenAIClient as an AsyncTranscriptionClient", () => {
  function createClient(): OpenAIClient {
    return new OpenAIClient({ apiKey: "test-key", model: "gpt-transcribe", pseudonymizationKey: Buffer.alloc(32, 7) });
  }

  it("returns metadata duration for a valid sub-second WAV", async (t) => {
    t.mock.method(Transcriptions.prototype, "create", async () => ({ text: "hello from openai" }));

    const result = await createClient().transcribe(
      request({
        audio: createPcmWav(0.2),
        filename: "voice.wav",
        mimeType: "audio/wav",
      }),
    );

    assert.equal(result.text, "hello from openai");
    assert.ok(Math.abs(result.durationSeconds - 0.2) < 0.001);
  });

  it("falls back to a positive whole estimate when metadata cannot be parsed", async (t) => {
    t.mock.method(Transcriptions.prototype, "create", async () => ({ text: "hello from openai" }));

    const result = await createClient().transcribe(request());

    assert.equal(result.durationSeconds, 1);
  });

  it("sends no prompt", async (t) => {
    let captured: { prompt?: string } | undefined;
    t.mock.method(Transcriptions.prototype, "create", async (body: { prompt?: string }) => {
      captured = body;
      return { text: "ok" };
    });

    await createClient().transcribe(request());

    assert.equal(captured?.prompt, undefined);
  });

  it("sends only what gpt-transcribe takes: languages, product names and a JSON answer", async (t) => {
    let captured: Record<string, unknown> = {};
    t.mock.method(Transcriptions.prototype, "create", async (body: Record<string, unknown>) => {
      captured = body;
      return { text: "ok", languages: [{ code: "en" }] };
    });

    const result = await createClient().transcribe(request());

    const { file, ...rest } = captured;
    assert.ok(file);
    assert.deepEqual(rest, {
      model: "gpt-transcribe",
      languages: ["en", "ro"],
      keywords: [...SPEECH_PRODUCT_NAMES],
      response_format: "json",
    });
    assert.equal(result.text, "ok");
  });

  it("keeps the product names within what OpenAI accepts", () => {
    assert.ok(SPEECH_PRODUCT_NAMES.includes("Sesori") && SPEECH_PRODUCT_NAMES.includes("VESPR"));
    for (const name of SPEECH_PRODUCT_NAMES) {
      assert.doesNotMatch(name, /[<>\r\n]/);
    }
  });

  it("maps caller cancellation to cancelled", async (t) => {
    const controller = new AbortController();
    t.mock.method(Transcriptions.prototype, "create", async () => {
      controller.abort();
      throw Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" });
    });

    await expectReason(
      () => createClient().transcribe(request({ signal: controller.signal })),
      TranscriptionFailureReason.Cancelled,
    );
  });

  it("classifies provider failures without choosing public HTTP behavior", async (t) => {
    let thrown: unknown = new Error("placeholder");
    t.mock.method(Transcriptions.prototype, "create", async () => {
      throw thrown;
    });

    const cases: ReadonlyArray<readonly [unknown, TranscriptionFailureReason]> = [
      [
        Object.assign(new Error("timed out"), { name: "APIConnectionTimeoutError" }),
        TranscriptionFailureReason.Timeout,
      ],
      [
        Object.assign(new Error("connection failed"), { name: "APIConnectionError" }),
        TranscriptionFailureReason.Unavailable,
      ],
      [
        Object.assign(new Error("aborted internally"), { name: "APIUserAbortError" }),
        TranscriptionFailureReason.Unavailable,
      ],
      [
        Object.assign(new Error("quota"), { status: 429, code: "insufficient_quota" }),
        TranscriptionFailureReason.QuotaExhausted,
      ],
      [
        Object.assign(new Error("billing"), { status: 429, type: "billing_hard_limit_reached" }),
        TranscriptionFailureReason.QuotaExhausted,
      ],
      [Object.assign(new Error("rate limited"), { status: 429 }), TranscriptionFailureReason.Capacity],
      [Object.assign(new Error("request timeout"), { status: 408 }), TranscriptionFailureReason.Timeout],
      [Object.assign(new Error("server error"), { status: 500 }), TranscriptionFailureReason.Unavailable],
      [Object.assign(new Error("bad audio"), { status: 400 }), TranscriptionFailureReason.InvalidInput],
      [Object.assign(new Error("unsupported audio"), { status: 415 }), TranscriptionFailureReason.InvalidInput],
      [Object.assign(new Error("unauthorized"), { status: 401 }), TranscriptionFailureReason.ProviderRejected],
      [new Error("unknown local failure"), TranscriptionFailureReason.Internal],
    ];

    for (const [candidate, expected] of cases) {
      thrown = candidate;
      await expectReason(() => createClient().transcribe(request()), expected);
    }
  });

  it("marks a 400 and a 422 as a refused request", async (t) => {
    for (const status of [400, 401, 413, 415, 422, 500]) {
      t.mock.method(Transcriptions.prototype, "create", async () => {
        throw Object.assign(new Error("refused"), { status });
      });
      await assert.rejects(
        createClient().transcribe(request()),
        { requestRefused: status === 400 || status === 422 },
        String(status),
      );
    }
  });

  it("classifies an empty successful transcript as unusable audio", async (t) => {
    let text = "";
    t.mock.method(Transcriptions.prototype, "create", async () => ({ text }));

    for (const candidate of ["", "   ", "\n\t"]) {
      text = candidate;
      await expectReason(() => createClient().transcribe(request()), TranscriptionFailureReason.UnusableAudio);
    }
  });

  it("classifies a malformed successful payload as malformed output", async (t) => {
    let response: unknown = {};
    t.mock.method(Transcriptions.prototype, "create", async () => response as never);

    for (const candidate of [{}, { text: 42 }, null]) {
      response = candidate;
      await expectReason(() => createClient().transcribe(request()), TranscriptionFailureReason.MalformedOutput);
    }
  });

  it("never leaks a raw provider message through the thrown failure", async (t) => {
    const secret = "openai-internal-detail-should-not-escape";
    t.mock.method(Transcriptions.prototype, "create", async () => {
      throw Object.assign(new Error(secret), { status: 500 });
    });

    await assert.rejects(
      () => createClient().transcribe(request()),
      (error: unknown) => {
        assert.ok(error instanceof TranscriptionFailure);
        assert.ok(!inspect(error, { depth: null, showHidden: true }).includes(secret));
        return true;
      },
    );
  });
});

describe("OpenAIClient text requests", () => {
  it("carry a reference derived from the account id, never the id itself", async (t) => {
    const userId = "64b7f0c2a1b2c3d4e5f60718";
    const pseudonymizationKey = Buffer.alloc(32, 7);
    const sent: unknown[] = [];
    t.mock.method(Completions.prototype, "create", async (body: unknown) => {
      sent.push(body);
      return { choices: [{ finish_reason: "stop", message: { content: "text", refusal: null } }] };
    });
    const client = new OpenAIClient({ apiKey: "test-key", model: "gpt-transcribe", pseudonymizationKey });

    await client.chatCompletion({ system: "s", userMessage: "u", userId });
    await client.chatCompletionOutcome({ system: "s", userMessage: "u", model: "m", userId });

    assert.equal(sent.length, 2);
    for (const body of sent) {
      assert.equal(
        (body as { safety_identifier: string }).safety_identifier,
        providerUserReferenceFor({ userId, pseudonymizationKey }),
      );
      assert.ok(!JSON.stringify(body).includes(userId));
    }
  });
});

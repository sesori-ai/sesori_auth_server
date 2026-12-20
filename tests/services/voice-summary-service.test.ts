import { describe, it, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { ChatCompletionOutcome } from "../../src/clients/openai-client.js";
import { InternalServerError, QuotaExceededError } from "../../src/lib/errors.js";
import {
  DAILY_VOICE_SUMMARY_LIMIT,
  MAX_SUMMARY_BYTES,
  MAX_TRANSCRIPT_CHARS,
  VoiceSummaryService,
} from "../../src/services/voice-summary-service.js";

type CompletionArgs = { system: string; userMessage: string; model?: string; userId: string };

function stop(text: string | null): ChatCompletionOutcome {
  return { text, refusal: null, finishReason: "stop" };
}

function createService(args: {
  outcome?: ChatCompletionOutcome | Error;
  previousCount?: number;
  completions?: CompletionArgs[];
  clock?: number[];
}) {
  const completions = args.completions ?? [];
  const clock = args.clock ?? [1_000, 1_250];
  return new VoiceSummaryService({
    openai: {
      chatCompletionOutcome: async (completion: CompletionArgs) => {
        completions.push(completion);
        if (args.outcome instanceof Error) {
          throw args.outcome;
        }
        return args.outcome ?? stop("A short summary.");
      },
    },
    dailyUsageRepo: {
      incrementVoiceSummaryRequestCount: async () => ({ previousCount: args.previousCount ?? 0 }),
    },
    model: "gpt-5-nano",
    now: () => clock.shift() ?? 0,
  });
}

describe("VoiceSummaryService", () => {
  afterEach(() => {
    mock.restoreAll();
  });

  it("returns the summary and the generation time for a completed reply", async () => {
    const completions: CompletionArgs[] = [];
    const service = createService({ outcome: stop("  The user fixed the build.  "), completions, clock: [10, 742.6] });

    const result = await service.generateSummary({ userId: "u1", transcript: "User: fix the build" });

    assert.deepEqual(result, { summary: "The user fixed the build.", generationMs: 733 });
    assert.equal(completions.length, 1);
    assert.equal(completions[0]?.model, "gpt-5-nano");
    assert.equal(completions[0]?.userId, "u1");
    assert.equal(completions[0]?.userMessage, "User: fix the build");
  });

  it("keeps only the newest part of a long transcript", async () => {
    const completions: CompletionArgs[] = [];
    const service = createService({ completions });
    const transcript = `${"old ".repeat(10_000)}${"x".repeat(MAX_TRANSCRIPT_CHARS - 3)}END`;

    await service.generateSummary({ userId: "u1", transcript });

    const sent = completions[0]?.userMessage ?? "";
    assert.equal(sent.length, MAX_TRANSCRIPT_CHARS);
    assert.ok(sent.endsWith("END"));
    assert.ok(!sent.includes("old"));
  });

  it("drops a low surrogate left at the start of the kept transcript", async () => {
    const completions: CompletionArgs[] = [];
    const service = createService({ completions });
    const transcript = `😀${"a".repeat(MAX_TRANSCRIPT_CHARS - 1)}`;

    await service.generateSummary({ userId: "u1", transcript });

    assert.equal(completions[0]?.userMessage, "a".repeat(MAX_TRANSCRIPT_CHARS - 1));
  });

  it("caps the summary in UTF-8 bytes without splitting a character", async () => {
    const service = createService({ outcome: stop("é".repeat(MAX_SUMMARY_BYTES)) });

    const { summary } = await service.generateSummary({ userId: "u1", transcript: "t" });

    assert.ok(Buffer.byteLength(summary, "utf8") <= MAX_SUMMARY_BYTES);
    assert.ok(Buffer.byteLength(summary, "utf8") >= MAX_SUMMARY_BYTES - 1);
    assert.ok(!summary.includes("\uFFFD"));
  });

  it("refuses once the daily limit is used", async () => {
    const completions: CompletionArgs[] = [];
    const service = createService({ previousCount: DAILY_VOICE_SUMMARY_LIMIT, completions });

    await assert.rejects(service.generateSummary({ userId: "u1", transcript: "t" }), QuotaExceededError);
    assert.equal(completions.length, 0);
  });

  it("fails on a cut-off or filtered reply even when it has text", async () => {
    for (const finishReason of ["length", "content_filter", "tool_calls", "function_call"]) {
      const service = createService({ outcome: { text: "Partial summary", refusal: null, finishReason } });

      await assert.rejects(
        service.generateSummary({ userId: "u1", transcript: "t" }),
        InternalServerError,
        finishReason,
      );
    }
  });

  it("fails on an unknown finish reason and logs only the reason", async () => {
    const warn = mock.method(console, "warn", () => undefined);
    const service = createService({ outcome: { text: "Secret summary text", refusal: null, finishReason: "novel" } });

    await assert.rejects(service.generateSummary({ userId: "u1", transcript: "t" }), InternalServerError);
    assert.equal(warn.mock.callCount(), 1);
    const logged = JSON.stringify(warn.mock.calls[0]?.arguments);
    assert.ok(logged.includes("novel"));
    assert.ok(!logged.includes("Secret summary text"));
  });

  it("fails on a refusal", async () => {
    const service = createService({
      outcome: { text: "Some text", refusal: "I can't help with that.", finishReason: "stop" },
    });

    await assert.rejects(service.generateSummary({ userId: "u1", transcript: "t" }), InternalServerError);
  });

  it("fails when the completion fails or is blank", async () => {
    await assert.rejects(
      createService({ outcome: new Error("boom") }).generateSummary({ userId: "u1", transcript: "t" }),
      InternalServerError,
    );
    await assert.rejects(
      createService({ outcome: stop("   ") }).generateSummary({ userId: "u1", transcript: "t" }),
      InternalServerError,
    );
    await assert.rejects(
      createService({ outcome: stop(null) }).generateSummary({ userId: "u1", transcript: "t" }),
      InternalServerError,
    );
  });
});

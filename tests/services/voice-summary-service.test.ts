import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { InternalServerError, QuotaExceededError } from "../../src/lib/errors.js";
import {
  DAILY_VOICE_SUMMARY_LIMIT,
  MAX_SUMMARY_BYTES,
  MAX_TRANSCRIPT_CHARS,
  VoiceSummaryService,
} from "../../src/services/voice-summary-service.js";

type CompletionArgs = { system: string; userMessage: string; model?: string; userId: string };

function createService(args: {
  reply?: string | Error;
  previousCount?: number;
  completions?: CompletionArgs[];
  clock?: number[];
}) {
  const completions = args.completions ?? [];
  const clock = args.clock ?? [1_000, 1_250];
  return new VoiceSummaryService({
    openai: {
      chatCompletion: async (completion: CompletionArgs) => {
        completions.push(completion);
        if (args.reply instanceof Error) {
          throw args.reply;
        }
        return args.reply ?? "A short summary.";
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
  it("returns the summary and the generation time", async () => {
    const completions: CompletionArgs[] = [];
    const service = createService({ reply: "  The user fixed the build.  ", completions, clock: [10, 742.6] });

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

  it("caps the summary in UTF-8 bytes without splitting a character", async () => {
    const service = createService({ reply: "é".repeat(MAX_SUMMARY_BYTES) });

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

  it("fails with an internal error when the completion fails or is blank", async () => {
    await assert.rejects(
      createService({ reply: new Error("boom") }).generateSummary({ userId: "u1", transcript: "t" }),
      InternalServerError,
    );
    await assert.rejects(
      createService({ reply: "   " }).generateSummary({ userId: "u1", transcript: "t" }),
      InternalServerError,
    );
  });
});

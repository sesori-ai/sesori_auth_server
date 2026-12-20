import type { ChatCompletionOutcome, OpenAIClient } from "../clients/openai-client.js";
import { InternalServerError, QuotaExceededError } from "../lib/errors.js";
import type { VoiceSummaryReply } from "../models/voice-omnio.js";
import type { DailyUsageRepository } from "../repositories/daily-usage-repo.js";
import { OpenAiFinishReason } from "../types/openai.js";

export const DAILY_VOICE_SUMMARY_LIMIT = 100;

/** Longer transcripts keep only their newest part: the recent conversation matters most to a voice session. */
export const MAX_TRANSCRIPT_CHARS = 60_000;

/** Soniox `state` entries hold at most 4,000 bytes; this leaves room for the phone's framing (plan D18). */
export const MAX_SUMMARY_BYTES = 3_500;

const SYSTEM_PROMPT =
  "You summarize a conversation between a user and Sesori, their AI coding orchestrator. A voice assistant reads " +
  "your summary to pick up the conversation. Cover what the user wants, what was decided, what was done and what is " +
  "still open or in progress, with the names of projects, agents and features. Write plain prose for listening, no " +
  "markdown, at most 3,000 characters. Reply with the summary only.";

export class VoiceSummaryService {
  readonly #openai: Pick<OpenAIClient, "chatCompletionOutcome">;
  readonly #dailyUsageRepo: Pick<DailyUsageRepository, "incrementVoiceSummaryRequestCount">;
  readonly #model: string;
  readonly #now: () => number;

  constructor(deps: {
    openai: Pick<OpenAIClient, "chatCompletionOutcome">;
    dailyUsageRepo: Pick<DailyUsageRepository, "incrementVoiceSummaryRequestCount">;
    model: string;
    now?: () => number;
  }) {
    this.#openai = deps.openai;
    this.#dailyUsageRepo = deps.dailyUsageRepo;
    this.#model = deps.model;
    this.#now = deps.now ?? (() => performance.now());
  }

  async generateSummary(args: { userId: string; transcript: string }): Promise<VoiceSummaryReply> {
    const { previousCount } = await this.#dailyUsageRepo.incrementVoiceSummaryRequestCount({ userId: args.userId });
    if (previousCount >= DAILY_VOICE_SUMMARY_LIMIT) {
      throw new QuotaExceededError({
        service: "voice_summary",
        debugMessage: `Daily voice summary limit reached: ${previousCount}/${DAILY_VOICE_SUMMARY_LIMIT}`,
      });
    }

    const startedAt = this.#now();
    let outcome: ChatCompletionOutcome;
    try {
      outcome = await this.#openai.chatCompletionOutcome({
        system: SYSTEM_PROMPT,
        userMessage: keepNewest({ text: args.transcript, maxChars: MAX_TRANSCRIPT_CHARS }),
        model: this.#model,
        userId: args.userId,
      });
    } catch (error) {
      // Never pass the error on: OpenAI's message and body can echo the transcript.
      throw new InternalServerError({
        debugMessage: `Voice summary completion failed (status ${providerStatus({ error })})`,
      });
    }
    const generationMs = Math.round(this.#now() - startedAt);

    // The phone treats the summary as authoritative, so a cut-off, filtered or refused reply is a failure.
    const text = completedText({ outcome });
    const summary = text === null ? "" : truncateUtf8({ text: text.trim(), maxBytes: MAX_SUMMARY_BYTES });
    if (!summary) {
      throw new InternalServerError({ debugMessage: "Voice summary completion did not finish with usable text" });
    }

    return { summary, generationMs };
  }
}

/** The provider's numeric HTTP status, the only detail of its error we log. */
function providerStatus(args: { error: unknown }): string {
  const status: unknown = args.error instanceof Error && "status" in args.error ? args.error.status : undefined;
  return typeof status === "number" ? String(status) : "none";
}

/** The reply text only when the model stopped on its own and did not refuse; never logs the text. */
function completedText(args: { outcome: ChatCompletionOutcome }): string | null {
  if (args.outcome.refusal !== null) {
    return null;
  }

  switch (args.outcome.finishReason) {
    case OpenAiFinishReason.Stop:
      return args.outcome.text;
    case OpenAiFinishReason.Length:
    case OpenAiFinishReason.ContentFilter:
    case OpenAiFinishReason.ToolCalls:
    case OpenAiFinishReason.FunctionCall:
      return null;
    default:
      console.warn("[VoiceSummary] Unknown OpenAI finish reason", { finishReason: args.outcome.finishReason });
      return null;
  }
}

/** The newest `maxChars` code units, without a low surrogate orphaned at the cut. */
function keepNewest(args: { text: string; maxChars: number }): string {
  const kept = args.text.slice(-args.maxChars);
  const first = kept.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? kept.slice(1) : kept;
}

/** Cuts to at most `maxBytes` of UTF-8 without leaving half a character at the end. */
function truncateUtf8(args: { text: string; maxBytes: number }): string {
  const bytes = Buffer.from(args.text, "utf8");
  if (bytes.length <= args.maxBytes) {
    return args.text;
  }

  return bytes
    .subarray(0, args.maxBytes)
    .toString("utf8")
    .replace(/\uFFFD+$/, "");
}

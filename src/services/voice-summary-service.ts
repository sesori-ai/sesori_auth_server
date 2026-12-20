import type { OpenAIClient } from "../clients/openai-client.js";
import { InternalServerError, QuotaExceededError } from "../lib/errors.js";
import type { VoiceSummaryReply } from "../models/voice-omnio.js";
import type { DailyUsageRepository } from "../repositories/daily-usage-repo.js";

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
  readonly #openai: Pick<OpenAIClient, "chatCompletion">;
  readonly #dailyUsageRepo: Pick<DailyUsageRepository, "incrementVoiceSummaryRequestCount">;
  readonly #model: string;
  readonly #now: () => number;

  constructor(deps: {
    openai: Pick<OpenAIClient, "chatCompletion">;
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
    let raw: string;
    try {
      raw = await this.#openai.chatCompletion({
        system: SYSTEM_PROMPT,
        userMessage: args.transcript.slice(-MAX_TRANSCRIPT_CHARS),
        model: this.#model,
        userId: args.userId,
      });
    } catch (error) {
      throw new InternalServerError({ debugMessage: "Voice summary completion failed", nestedError: error });
    }
    const generationMs = Math.round(this.#now() - startedAt);

    const summary = truncateUtf8({ text: raw.trim(), maxBytes: MAX_SUMMARY_BYTES });
    if (!summary) {
      throw new InternalServerError({ debugMessage: "Voice summary completion was blank" });
    }

    return { summary, generationMs };
  }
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

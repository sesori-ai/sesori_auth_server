import OpenAI, { toFile } from "openai";
import type { ChatCompletionCreateParamsNonStreaming } from "openai/resources/chat/completions";
import { parseBuffer } from "music-metadata";
import type { AsyncTranscriptionClient } from "./async-transcription-client.js";
import {
  SPEECH_PRODUCT_NAMES,
  TranscriptionFailure,
  TranscriptionFailureReason,
  toProviderRequestId,
  type TranscriptionRequest,
  type TranscriptionResult,
} from "../types/transcription.js";
import { providerUserReferenceFor } from "../lib/provider-user-reference.js";

/** A chat completion's first choice, unjudged: callers decide which finish reasons they accept. */
export type ChatCompletionOutcome = {
  text: string | null;
  refusal: string | null;
  /** OpenAI's `finish_reason`, kept as a raw string so a value newer than the SDK reaches the caller. */
  finishReason: string;
};

export class OpenAIClient implements AsyncTranscriptionClient {
  readonly #client: OpenAI;
  readonly #model: string;
  readonly #pseudonymizationKey: Uint8Array;

  constructor(args: { apiKey: string; model: string; pseudonymizationKey: Uint8Array }) {
    this.#client = new OpenAI({
      apiKey: args.apiKey,
      maxRetries: 2,
      timeout: 60_000,
    });
    this.#model = args.model;
    this.#pseudonymizationKey = args.pseudonymizationKey;
  }

  async transcribe(request: TranscriptionRequest): Promise<TranscriptionResult> {
    try {
      const file = await toFile(request.audio, request.filename, { type: request.mimeType });

      const [response, durationSeconds] = await Promise.all([
        this.#client.audio.transcriptions.create(
          {
            file,
            model: this.#model,
            languages: request.languages,
            keywords: [...SPEECH_PRODUCT_NAMES],
            response_format: "json",
          },
          { signal: request.signal },
        ),
        OpenAIClient.parseAudioDuration(request.audio, request.mimeType),
      ]);

      return { text: parseOpenAITranscriptText(response), durationSeconds };
    } catch (error) {
      if (error instanceof TranscriptionFailure) {
        throw error;
      }

      const reason = request.signal?.aborted
        ? TranscriptionFailureReason.Cancelled
        : toOpenAITranscriptionFailureReason(error);
      throw new TranscriptionFailure(reason, {
        providerError: {
          provider: "openai",
          status: readOpenAIErrorStatus({ error }),
          requestId: error instanceof OpenAI.APIError ? toProviderRequestId(error.requestID) : undefined,
        },
      });
    }
  }

  /**
   * Generate a chat completion using the OpenAI API.
   * @param args - Configuration for the chat completion request
   * @param args.system - System prompt to set the assistant's behavior
   * @param args.userMessage - User message to send to the assistant
   * @param args.model - Model to use (overrides the default model if provided)
   * @param args.responseFormat - Optional response format (e.g., a JSON schema)
   * @param args.userId - Account the request is for; OpenAI only gets a reference derived from it
   * @returns The content string from the first choice in the response
   */
  async chatCompletion(args: {
    system: string;
    userMessage: string;
    model?: string;
    responseFormat?: ChatCompletionCreateParamsNonStreaming["response_format"];
    userId: string;
  }): Promise<string> {
    const response = await this.#client.chat.completions.create(
      {
        model: args.model ?? this.#model,
        messages: [
          { role: "system", content: args.system },
          { role: "user", content: args.userMessage },
        ],
        ...(args.responseFormat ? { response_format: args.responseFormat } : {}),
        reasoning_effort: "none",
        safety_identifier: this.#safetyIdentifierFor({ userId: args.userId }),
      },
      { timeout: 30_000 },
    );

    const content = response.choices[0]?.message.content;
    if (!content) {
      throw new Error("No content in chat completion response");
    }

    return content;
  }

  #safetyIdentifierFor(args: { userId: string }): string {
    return providerUserReferenceFor({ userId: args.userId, pseudonymizationKey: this.#pseudonymizationKey });
  }

  /** Like `chatCompletion`, but returns the finish reason and refusal instead of trusting any text. */
  async chatCompletionOutcome(args: {
    system: string;
    userMessage: string;
    model: string;
    userId: string;
  }): Promise<ChatCompletionOutcome> {
    const response = await this.#client.chat.completions.create(
      {
        model: args.model,
        messages: [
          { role: "system", content: args.system },
          { role: "user", content: args.userMessage },
        ],
        reasoning_effort: "none",
        safety_identifier: this.#safetyIdentifierFor({ userId: args.userId }),
      },
      { timeout: 30_000 },
    );

    const choice = response.choices[0];
    if (!choice) {
      throw new Error("No choice in chat completion response");
    }

    return {
      text: choice.message.content,
      refusal: choice.message.refusal ?? null,
      finishReason: String(choice.finish_reason),
    };
  }

  private static async parseAudioDuration(buffer: Buffer, mimeType: string): Promise<number> {
    try {
      const metadata = await parseBuffer(buffer, { mimeType });
      if (metadata.format.duration !== undefined && metadata.format.duration > 0) {
        return metadata.format.duration;
      }
      console.warn(
        `[OpenAIClient] Audio metadata missing duration (mime=${mimeType}, size=${buffer.length}), using size-based estimate`,
      );
    } catch (error) {
      console.error(
        `[OpenAIClient] Failed to parse audio metadata (mime=${mimeType}, size=${buffer.length}), using size-based estimate`,
        error,
      );
    }

    return OpenAIClient.estimateDurationFromSize(buffer.length, mimeType);
  }

  /**
   * Conservative byte-rate estimate for voice recordings.
   * - Uncompressed (WAV/PCM): ~96 KB/s  (16-bit, 48 kHz, mono)
   * - Compressed (MP3/AAC/Opus/WebM): ~16 KB/s  (128 kbps)
   * Uses Math.ceil so we never under-count against the daily quota.
   */
  private static estimateDurationFromSize(bytes: number, mimeType: string): number {
    const isUncompressed = mimeType.includes("wav") || mimeType.includes("pcm");
    const bytesPerSecond = isUncompressed ? 96_000 : 16_000;
    return Math.ceil(bytes / bytesPerSecond);
  }
}

const OPENAI_QUOTA_ERROR_CODES = new Set(["insufficient_quota", "billing_hard_limit_reached"]);

function parseOpenAITranscriptText(response: unknown): string {
  if (typeof response !== "object" || response === null || !("text" in response)) {
    throw new TranscriptionFailure(TranscriptionFailureReason.MalformedOutput);
  }

  const { text } = response as { text?: unknown };
  if (typeof text !== "string") {
    throw new TranscriptionFailure(TranscriptionFailureReason.MalformedOutput);
  }

  if (text.trim().length === 0) {
    throw new TranscriptionFailure(TranscriptionFailureReason.UnusableAudio);
  }

  return text;
}

function toOpenAITranscriptionFailureReason(error: unknown): TranscriptionFailureReason {
  const name = error instanceof Error ? error.name : undefined;
  if (error instanceof OpenAI.APIConnectionTimeoutError || name === "APIConnectionTimeoutError") {
    return TranscriptionFailureReason.Timeout;
  }

  if (error instanceof OpenAI.APIConnectionError || name === "APIConnectionError" || name === "APIUserAbortError") {
    return TranscriptionFailureReason.Unavailable;
  }

  const code = readOpenAIErrorString({ error, property: "code" });
  const type = readOpenAIErrorString({ error, property: "type" });
  if (
    (code !== undefined && OPENAI_QUOTA_ERROR_CODES.has(code)) ||
    (type !== undefined && OPENAI_QUOTA_ERROR_CODES.has(type))
  ) {
    return TranscriptionFailureReason.QuotaExhausted;
  }

  const status = readOpenAIErrorStatus({ error });
  if (status === 408) {
    return TranscriptionFailureReason.Timeout;
  }

  if (status === 429) {
    return TranscriptionFailureReason.Capacity;
  }

  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return TranscriptionFailureReason.InvalidInput;
  }

  if (status === 401 || status === 403 || status === 404) {
    return TranscriptionFailureReason.ProviderRejected;
  }

  if (status !== undefined && status >= 500) {
    return TranscriptionFailureReason.Unavailable;
  }

  return TranscriptionFailureReason.Internal;
}

function readOpenAIErrorString(input: { error: unknown; property: "code" | "type" }): string | undefined {
  if (typeof input.error !== "object" || input.error === null) {
    return undefined;
  }

  const value = Reflect.get(input.error, input.property);
  return typeof value === "string" ? value : undefined;
}

export function readOpenAIErrorStatus(input: { error: unknown }): number | undefined {
  if (typeof input.error !== "object" || input.error === null) {
    return undefined;
  }

  const status = Reflect.get(input.error, "status");
  return typeof status === "number" && Number.isInteger(status) ? status : undefined;
}

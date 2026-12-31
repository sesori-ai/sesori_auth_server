/**
 * Provider-neutral transcription domain types. Nothing here names a provider,
 * so services and routes stay independent of which client is configured.
 */

/** Closed set of transcription failures a provider client may report. */
export enum TranscriptionFailureReason {
  InvalidInput = "invalid_input",
  UnusableAudio = "unusable_audio",
  QuotaExhausted = "quota_exhausted",
  Capacity = "capacity",
  Unavailable = "unavailable",
  Timeout = "timeout",
  ProviderRejected = "provider_rejected",
  MalformedOutput = "malformed_output",
  Cancelled = "cancelled",
  Internal = "internal",
}

/** Deploy-time async provider selection. Single source for the config schema and the composition-root branch. */
export enum AsyncTranscriptionProvider {
  OpenAI = "openai",
  Soniox = "soniox",
}

/** Public HTTP compatibility policy selected alongside the async provider at composition. */
export enum AsyncTranscriptionPublicErrorPolicy {
  LegacyOpenAiV1 = "legacy_openai_v1",
  DetailedV1 = "detailed_v1",
}

/** Soniox project regions supported by the server-owned endpoint allowlist. */
export enum SonioxRegion {
  Us = "us",
  Eu = "eu",
}

export enum RealtimeProtocolVersion {
  V1 = 1,
}

export enum RealtimeAudioEncoding {
  PcmS16Le = "pcm_s16le",
}

export enum RealtimeSampleRate {
  Rate16000 = 16000,
  Rate24000 = 24000,
  Rate44100 = 44100,
  Rate48000 = 48000,
}

export enum RealtimeChannelCount {
  Mono = 1,
}

export enum RealtimeFinishedReason {
  Finished = "finished",
  SessionLimit = "session_limit",
  QuotaLimit = "quota_limit",
}

export enum RealtimeProtocolErrorCode {
  StartTimeout = "start_timeout",
  InvalidMessage = "invalid_message",
  UnsupportedProtocol = "unsupported_protocol",
  InvalidAudio = "invalid_audio",
  ProviderRejected = "provider_rejected",
  AudioTimeout = "audio_timeout",
  ProviderTimeout = "provider_timeout",
  InternalError = "internal_error",
  ProviderCapacity = "provider_capacity",
  QuotaExhausted = "quota_exhausted",
  ProviderUnavailable = "provider_unavailable",
  SlowClient = "slow_client",
  ServiceRestarting = "service_restarting",
}

export enum RealtimeClientMessageType {
  Start = "start",
  Finish = "finish",
  Cancel = "cancel",
}

export enum RealtimeServerEventType {
  Ready = "ready",
  Transcript = "transcript",
  Complete = "complete",
  Error = "error",
}

export enum RealtimeProviderEventType {
  Transcript = "transcript",
  Finished = "finished",
}

export enum RealtimeTranscriptionFailureReason {
  Capacity = "capacity",
  Unavailable = "unavailable",
  Timeout = "timeout",
  Configuration = "configuration",
  MalformedOutput = "malformed_output",
  Cancelled = "cancelled",
  Internal = "internal",
}

export type RealtimeAudioFormat = {
  readonly encoding: RealtimeAudioEncoding;
  readonly sampleRate: RealtimeSampleRate;
  readonly channels: RealtimeChannelCount;
};

/**
 * Provider-neutral realtime event, produced by an API boundary and consumed by
 * the client and session layers. It lives here rather than beside the client
 * interface so `src/api/` — which must not depend on `src/clients/` — can name
 * the shape it returns, matching the async adapter's direction of dependency.
 */
export type RealtimeProviderEvent =
  | {
      readonly type: RealtimeProviderEventType.Transcript;
      readonly confirmedDelta: string;
      readonly provisional: string;
      readonly finalAudioMs: number;
      readonly totalAudioMs: number;
    }
  | { readonly type: RealtimeProviderEventType.Finished };

export class RealtimeTranscriptionFailure extends Error {
  readonly reason: RealtimeTranscriptionFailureReason;

  constructor(reason: RealtimeTranscriptionFailureReason) {
    super(reason);
    this.name = "RealtimeTranscriptionFailure";
    this.reason = reason;
  }
}

/** Explicit regional REST endpoints. Resolved locally so SDK environment precedence can never redirect audio or credentials. */
export const SONIOX_REST_URL_BY_REGION = {
  [SonioxRegion.Us]: "https://api.soniox.com",
  [SonioxRegion.Eu]: "https://api.eu.soniox.com",
} as const satisfies Record<SonioxRegion, string>;

/**
 * Explicit regional realtime WebSocket endpoints, for the same reason as the
 * REST table above: passed as `realtime.ws_base_url`, they outrank the SDK's
 * `SONIOX_WS_URL` environment fallback and the `SONIOX_BASE_DOMAIN`-derived
 * default. Leaving the realtime endpoint to `region` alone would let an
 * environment variable stream audio and the API key to another host.
 */
export const SONIOX_REALTIME_WS_URL_BY_REGION = {
  [SonioxRegion.Us]: "wss://stt-rt.soniox.com/transcribe-websocket",
  [SonioxRegion.Eu]: "wss://stt-rt.eu.soniox.com/transcribe-websocket",
} as const satisfies Record<SonioxRegion, string>;

/**
 * Names speech providers often mishear: our products and the AI tools Sesori runs. Fixed text, the same for every
 * request, never anything from users. OpenAI rejects a request whose keyword contains `<`, `>` or a line break.
 */
export const SPEECH_PRODUCT_NAMES: readonly string[] = [
  "Sesori",
  "VESPR",
  "Claude Code",
  "Codex",
  "OpenCode",
  "Cursor",
  "GitHub Copilot",
  "Antigravity",
  "Hermes Agent",
  "Pi",
  "Oh My Pi",
  "DeepSeek",
  "Grok Build",
  "Muse Code",
];

export type SonioxContext = {
  readonly general: { key: string; value: string }[];
  readonly terms: string[];
};

/**
 * Soniox's docs say to lead with what the audio is about. The topic is fixed
 * text, like the terms, never project data, and stays general because not every project is
 * software.
 */
export function createSonioxContext(): SonioxContext {
  return {
    general: [{ key: "topic", value: "Dictating instructions to an AI assistant" }],
    terms: [...SPEECH_PRODUCT_NAMES],
  };
}

export type TranscriptionRequest = {
  audio: Buffer;
  filename: string;
  mimeType: string;
  languages: string[];
  signal?: AbortSignal;
};

export type TranscriptionResult = {
  text: string;
  durationSeconds: number;
};

/**
 * All that is kept of a provider's error. Its own text can name the speaker's languages or repeat what was said, so the
 * error itself is never attached as a `cause`, stored or logged.
 */
export type ProviderErrorDetails = {
  readonly provider: "openai" | "soniox";
  readonly status: number | undefined;
  readonly requestId: string | undefined;
};

/** A provider writes its request id itself, so one that doesn't look like an id is dropped. */
export function toProviderRequestId(value: unknown): string | undefined {
  return typeof value === "string" && /^[\w-]{16,64}$/.test(value) ? value : undefined;
}

/** The single failure type provider clients throw. */
export class TranscriptionFailure extends Error {
  readonly reason: TranscriptionFailureReason;
  /**
   * Cooldown in whole seconds that the provider itself asked for, when it
   * stated one (a `Retry-After` on a 429). Advisory and untrusted: the API
   * error layer clamps it before it can reach a response header. Absent means
   * "no provider guidance", not "retry immediately".
   */
  readonly retryAfterSeconds?: number;
  readonly providerError?: ProviderErrorDetails;

  constructor(
    reason: TranscriptionFailureReason,
    options?: { providerError?: ProviderErrorDetails; retryAfterSeconds?: number },
  ) {
    super(reason);
    this.name = "TranscriptionFailure";
    this.reason = reason;
    this.providerError = options?.providerError;

    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }

  /**
   * The provider refused the request as sent, so a different request can still succeed. Soniox answers 400 to a
   * language it doesn't take. OpenAI documents no status for that, so 422 counts too.
   */
  get requestRefused(): boolean {
    return this.providerError?.status === 400 || this.providerError?.status === 422;
  }
}

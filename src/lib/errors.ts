import { AccountDeletionRefusal } from "../models/account-deletion.js";
export class ApiError extends Error {
  public responseBody?: Record<string, unknown>;
  /** Positive whole seconds for a `Retry-After` header, set only by retryable errors. */
  public readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    public readonly errorCode: number,
    public readonly debugMessage?: string,
    public readonly nestedError?: unknown,
  ) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = this.constructor.name;
  }
}

export class BadRequestError extends ApiError {
  constructor(opts?: { debugMessage?: string; nestedError?: unknown }) {
    super("bad_request", 400, opts?.debugMessage, opts?.nestedError);
  }
}

export class UnauthenticatedError extends ApiError {
  constructor(opts?: { debugMessage?: string; nestedError?: unknown }) {
    super("unauthenticated", 401, opts?.debugMessage, opts?.nestedError);
  }
}

export class ForbiddenError extends ApiError {
  constructor(opts?: { debugMessage?: string; nestedError?: unknown }) {
    super("forbidden", 403, opts?.debugMessage, opts?.nestedError);
  }
}

/** The reply carries the reason as its error code; the apps decide by it. */
export class AccountDeletionRefusedError extends ApiError {
  constructor(args: { refusal: AccountDeletionRefusal }) {
    super(args.refusal, statusForRefusal(args), `Account deletion refused: ${args.refusal}`);
  }
}

function statusForRefusal(args: { refusal: AccountDeletionRefusal }): 403 | 409 {
  switch (args.refusal) {
    case AccountDeletionRefusal.BrowserProofUnavailable:
    case AccountDeletionRefusal.DifferentAccount:
      return 409;
    case AccountDeletionRefusal.ProofRejected:
    case AccountDeletionRefusal.DeletionPassInvalid:
      return 403;
  }
}

export class NotFoundError extends ApiError {
  constructor(opts?: { debugMessage?: string; nestedError?: unknown }) {
    super("not_found", 404, opts?.debugMessage, opts?.nestedError);
  }
}

export class InternalServerError extends ApiError {
  constructor(opts?: { debugMessage?: string; nestedError?: unknown }) {
    super("internal_server_error", 500, opts?.debugMessage, opts?.nestedError);
  }
}

export class QuotaExceededError extends ApiError {
  constructor(opts: { service: string; retryable?: boolean; debugMessage?: string; nestedError?: unknown }) {
    super("quota_exceeded", 429, opts.debugMessage, opts.nestedError);
    this.responseBody = {
      service: opts.service,
      ...(opts.retryable === undefined ? {} : { retryable: opts.retryable }),
    };
  }
}

/** The account has no email address on record, so nothing can be sent to it. */
export class AccountEmailMissingError extends ApiError {
  constructor(opts?: { debugMessage?: string }) {
    super("account_email_missing", 409, opts?.debugMessage);
  }
}

export class BadGatewayError extends ApiError {
  constructor(opts?: { debugMessage?: string; nestedError?: unknown }) {
    super("bad_gateway", 502, opts?.debugMessage, opts?.nestedError);
  }
}

const DEFAULT_RETRY_AFTER_SECONDS = 1;

/**
 * Upper bound on any provider-advised cooldown. A provider asking for a wait
 * longer than this is more likely misconfigured than authoritative, and the
 * value becomes a client-visible stall, so it is capped rather than trusted.
 */
const MAX_RETRY_AFTER_SECONDS = 300;

/**
 * Normalizes an untrusted provider-advised cooldown into a header-safe value.
 * Absent or nonsensical input falls back to the shipped 1-second default.
 */
function clampRetryAfterSeconds(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isSafeInteger(seconds) || seconds < DEFAULT_RETRY_AFTER_SECONDS) {
    return DEFAULT_RETRY_AFTER_SECONDS;
  }

  return Math.min(seconds, MAX_RETRY_AFTER_SECONDS);
}

type RetryableErrorOptions = {
  debugMessage?: string;
  nestedError?: unknown;
  /** Provider-advised cooldown in whole seconds; clamped before use. */
  retryAfterSeconds?: number;
};

/**
 * The process is shutting down and cannot answer this request truthfully.
 * Used where refusing beats guessing — a long poll released for shutdown has
 * no verified answer to serve, and a wrong one would be indistinguishable from
 * a real result. Mirrors the `service_restarting` signal the OAuth status poll
 * returns for `PendingAuthStatus.Shutdown`.
 */
export class ServiceRestartingError extends ApiError {
  public readonly retryAfterSeconds: number;

  constructor(opts?: RetryableErrorOptions) {
    super("service_restarting", 503, opts?.debugMessage, opts?.nestedError);
    this.responseBody = { retryable: true };
    this.retryAfterSeconds = clampRetryAfterSeconds(opts?.retryAfterSeconds);
  }
}

/**
 * Transcription provider failures. Each carries a fixed `retryable` flag so a
 * client can distinguish a transient outage from a permanent rejection; the
 * additive field is safe for released apps to ignore.
 */
export class TranscriptionInvalidInputError extends ApiError {
  constructor(opts?: { debugMessage?: string; nestedError?: unknown }) {
    super("bad_request", 400, opts?.debugMessage, opts?.nestedError);
    this.responseBody = { retryable: false };
  }
}

export class TranscriptionRequestError extends ApiError {
  constructor(opts: { error: string; statusCode: number; debugMessage?: string; nestedError?: unknown }) {
    super(opts.error, opts.statusCode, opts.debugMessage, opts.nestedError);
    this.responseBody = { retryable: false };
  }
}

export class TranscriptionRateLimitError extends ApiError {
  constructor(opts: { error: string }) {
    super(opts.error, 429);
    this.responseBody = { retryable: true };
  }
}

export class TranscriptionUnusableAudioError extends ApiError {
  constructor(opts?: { debugMessage?: string; nestedError?: unknown }) {
    super("transcription_provider_error", 502, opts?.debugMessage, opts?.nestedError);
    this.responseBody = { retryable: false };
  }
}

export class TranscriptionQuotaExhaustedError extends ApiError {
  constructor(opts?: { debugMessage?: string; nestedError?: unknown }) {
    super("transcription_unavailable", 503, opts?.debugMessage, opts?.nestedError);
    this.responseBody = { retryable: false };
  }
}

export class TranscriptionInternalError extends ApiError {
  constructor(opts?: { debugMessage?: string; nestedError?: unknown }) {
    super("internal_server_error", 500, opts?.debugMessage, opts?.nestedError);
    this.responseBody = { retryable: false };
  }
}

export class LegacyTranscriptionError extends ApiError {
  constructor(opts: { retryable: boolean; debugMessage?: string; nestedError?: unknown }) {
    super("internal_server_error", 500, opts.debugMessage, opts.nestedError);
    this.responseBody = { retryable: opts.retryable };
  }
}

export class TranscriptionUnavailableError extends ApiError {
  public readonly retryAfterSeconds: number;

  constructor(opts?: RetryableErrorOptions) {
    super("transcription_unavailable", 503, opts?.debugMessage, opts?.nestedError);
    this.responseBody = { retryable: true };
    this.retryAfterSeconds = clampRetryAfterSeconds(opts?.retryAfterSeconds);
  }
}

export class TranscriptionTimeoutError extends ApiError {
  public readonly retryAfterSeconds: number;

  constructor(opts?: RetryableErrorOptions) {
    super("transcription_timeout", 504, opts?.debugMessage, opts?.nestedError);
    this.responseBody = { retryable: true };
    this.retryAfterSeconds = clampRetryAfterSeconds(opts?.retryAfterSeconds);
  }
}

export class TranscriptionProviderError extends ApiError {
  public readonly retryAfterSeconds: number;

  constructor(opts?: RetryableErrorOptions) {
    super("transcription_provider_error", 502, opts?.debugMessage, opts?.nestedError);
    this.responseBody = { retryable: true };
    this.retryAfterSeconds = clampRetryAfterSeconds(opts?.retryAfterSeconds);
  }
}

export class TranscriptionConfigurationError extends ApiError {
  constructor(opts?: { debugMessage?: string; nestedError?: unknown }) {
    super("transcription_configuration_error", 500, opts?.debugMessage, opts?.nestedError);
    this.responseBody = { retryable: false };
  }
}

export function safeErrorType(input: { error: unknown }): string {
  return input.error instanceof Error ? input.error.name : "UnknownError";
}

export type SafeErrorDetails = { errorType: string; code?: string | number; frames: string[] };

/**
 * What a log line may say about an error: its type, code and stack frames. Never its message or other fields, because
 * a database error, for example, quotes the key it failed on there.
 */
export function safeErrorDetails(input: { error: unknown }): SafeErrorDetails {
  const { error } = input;
  if (!(error instanceof Error)) {
    return { errorType: safeErrorType({ error }), frames: [] };
  }

  // The OpenAI SDK's errors, for one, leave `name` at "Error"; only their class tells a rate limit from an outage.
  const errorType = error.name === "Error" ? error.constructor.name : error.name;
  const code = "code" in error ? error.code : undefined;
  return {
    errorType,
    ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
    frames: stackFrames({ error }),
  };
}

/** The stack without the message it starts with. A message changed since can't be cut out, so then there are none. */
function stackFrames(input: { error: Error }): string[] {
  const { stack, message } = input.error;
  const messageStart = stack?.indexOf(message) ?? -1;
  if (stack === undefined || messageStart === -1) {
    return [];
  }

  return stack
    .slice(messageStart + message.length)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "));
}

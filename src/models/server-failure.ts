/**
 * The only error types a server failure is stored with: the names of our own `ApiError` classes that can answer 500
 * or above, and `unknown` for every other error. Add a new 5xx `ApiError` class here, or it counts as `unknown`.
 */
export enum ServerFailureErrorType {
  InternalServerError = "InternalServerError",
  BadGatewayError = "BadGatewayError",
  ServiceRestartingError = "ServiceRestartingError",
  TranscriptionRequestError = "TranscriptionRequestError",
  TranscriptionUnusableAudioError = "TranscriptionUnusableAudioError",
  TranscriptionQuotaExhaustedError = "TranscriptionQuotaExhaustedError",
  TranscriptionInternalError = "TranscriptionInternalError",
  LegacyTranscriptionError = "LegacyTranscriptionError",
  TranscriptionUnavailableError = "TranscriptionUnavailableError",
  TranscriptionTimeoutError = "TranscriptionTimeoutError",
  TranscriptionProviderError = "TranscriptionProviderError",
  TranscriptionConfigurationError = "TranscriptionConfigurationError",
  Unknown = "unknown",
}

export type ServerFailureCount = {
  /** UTC day as YYYY-MM-DD. */
  day: string;
  /** Method and route template, such as `POST /voice/transcribe`. */
  route: string;
  status: number;
  errorType: ServerFailureErrorType;
  count: number;
};

export type ServerFailuresReply = { failures: ServerFailureCount[] };

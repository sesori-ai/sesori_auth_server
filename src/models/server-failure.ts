import { z } from "zod";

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

export const serverFailureCountSchema = z.object({
  day: z.iso.date(), // UTC
  route: z.string(), // method and route template, such as `POST /voice/transcribe`
  status: z.number().int(),
  errorType: z.enum(ServerFailureErrorType),
  count: z.number().int(),
});

export type ServerFailureCount = z.infer<typeof serverFailureCountSchema>;

export const serverFailuresReplySchema = z.object({ failures: z.array(serverFailureCountSchema) });

export type ServerFailuresReply = z.infer<typeof serverFailuresReplySchema>;

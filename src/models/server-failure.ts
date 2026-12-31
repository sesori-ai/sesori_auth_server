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

/** Work whose failure no answer shows. Each value is stored in `route`, with status 500. */
export enum BackgroundTask {
  AccountDeletion = "background account-deletion",
  SonioxCleanup = "background soniox-cleanup",
  IssueReportMirror = "background issue-report-mirror",
  PushIdDeletion = "background push-id-deletion",
  RelayConnectionClose = "background relay-connection-close",
  TranscriptionUsageWrite = "background transcription-usage-write",
}

export const serverFailureCountSchema = z.object({
  day: z.iso.date(), // UTC
  route: z.string(), // `POST /voice/transcribe` (method and route template) or a `BackgroundTask`
  status: z.number().int(),
  errorType: z.enum(ServerFailureErrorType),
  count: z.number().int(),
});

export type ServerFailureCount = z.infer<typeof serverFailureCountSchema>;

export const serverFailuresReplySchema = z.object({ failures: z.array(serverFailureCountSchema) });

export type ServerFailuresReply = z.infer<typeof serverFailuresReplySchema>;

import { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import multipart from "@fastify/multipart";
import {
  ApiError,
  BadRequestError,
  TranscriptionInternalError,
  TranscriptionInvalidInputError,
  TranscriptionRateLimitError,
  TranscriptionRequestError,
  UnauthenticatedError,
} from "../lib/errors.js";
import { recordingLanguages } from "../lib/recording-languages.js";
import { createRequestCloseSignal, isClientConnectionOpen } from "../lib/request-close-signal.js";
import type { GlossaryAddReply, GlossaryListReply, GlossaryRemoveReply, TranscribeReply } from "../models/api.js";
import { glossaryListQuerySchema, glossaryWordsBodySchema, transcribeMultipartSchema } from "../models/voice.js";
import { TranscriptionCancelledError, type VoiceService } from "../services/voice-service.js";

const AUDIO_MAX_FILE_SIZE = 25 * 1024 * 1024;
const AUDIO_FIELD_NAME = "audio";
const TRANSCRIBE_FIELD_MAX_SIZE = 1024;

// MIME types accepted by the OpenAI Whisper API.
const ALLOWED_AUDIO_MIMES = new Set([
  "audio/mpeg",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/wav",
  "audio/webm",
  "audio/ogg",
  "audio/flac",
]);

// 10 requests per minute per authenticated user (service-level safety limit).
// keyGenerator keys by Authorization header (user-specific token, available before auth parsing).
// Falls back to IP when no Authorization header is present (unauthenticated requests).
const TRANSCRIBE_RATE_LIMIT = {
  max: 10,
  timeWindow: "1 minute",
  keyGenerator: (request: FastifyRequest) => request.headers.authorization ?? request.ip,
  errorResponseBuilder: (_request: FastifyRequest, context: { after: string }) =>
    new TranscriptionRateLimitError({ error: `Rate limit exceeded, retry in ${context.after}` }),
};

export type VoiceRouteOptions = {
  voiceService: VoiceService;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
};

/**
 * Returns the authenticated user's ID from the request.
 * Throws UnauthenticatedError defensively if requireAuth somehow did not set the user.
 */
function getUserId(request: FastifyRequest): string {
  if (!request.user) throw new UnauthenticatedError();
  return request.user.userId;
}

/** Reports whether the multipart parser rejected the upload for exceeding the file-size limit. */
function isFileTooLargeError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "FST_REQ_FILE_TOO_LARGE";
}

/**
 * Reads the transcription multipart body: exactly one `audio` file plus at most
 * one optional, ignored `projectKey` text field, accepted in any part order.
 */
async function readTranscribeRequest(request: FastifyRequest): Promise<{
  buffer: Buffer;
  filename: string;
  mimetype: string;
}> {
  let audio: { buffer: Buffer; filename: string; mimetype: string } | null = null;
  // Null-prototype map: a `__proto__` part must land as an own key so the strict
  // schema rejects it as an unknown field instead of silently vanishing.
  const fields: Record<string, string> = Object.create(null);

  try {
    for await (const part of request.parts()) {
      if (part.type === "file") {
        // Drain a rejected file stream before throwing so the parser can finish
        // its cleanup instead of stalling on an unconsumed part.
        if (part.fieldname !== AUDIO_FIELD_NAME || audio !== null) {
          part.file.resume();
          throw new BadRequestError({ debugMessage: "Unexpected file part" });
        }

        if (!ALLOWED_AUDIO_MIMES.has(part.mimetype)) {
          part.file.resume();
          // The type is the caller's own text, so only one of a usual shape is logged.
          const isUsualType = /^(audio|video|application)\/[a-z0-9.+-]{1,40}$/.test(part.mimetype);
          throw new BadRequestError({
            debugMessage: `Unsupported audio MIME type: ${isUsualType ? part.mimetype : "other"}`,
          });
        }

        audio = { buffer: await part.toBuffer(), filename: part.filename, mimetype: part.mimetype };
        continue;
      }

      if (Object.hasOwn(fields, part.fieldname) || part.valueTruncated || typeof part.value !== "string") {
        throw new BadRequestError({ debugMessage: "Invalid text part" });
      }

      fields[part.fieldname] = part.value;
    }
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }

    // FST_REQ_FILE_TOO_LARGE carries its own 413; the global handler must keep
    // that status rather than see an oversized upload reported as a 400.
    if (isFileTooLargeError(error)) {
      throw error;
    }

    throw new BadRequestError({
      debugMessage: "Request must be multipart/form-data with an audio file",
      nestedError: error,
    });
  }

  if (!audio) {
    throw new BadRequestError({ debugMessage: "No audio file provided" });
  }

  if (audio.buffer.length === 0) {
    throw new BadRequestError({ debugMessage: "Audio file is empty" });
  }

  const parsedFields = transcribeMultipartSchema.safeParse(fields);
  if (!parsedFields.success) {
    throw new BadRequestError({ debugMessage: "Invalid multipart fields", nestedError: parsedFields.error.issues });
  }

  return audio;
}

export const voiceRoutes: FastifyPluginAsync<VoiceRouteOptions> = async (fastify, opts) => {
  const { voiceService, requireAuth } = opts;

  await fastify.register(multipart, {
    limits: {
      fileSize: AUDIO_MAX_FILE_SIZE,
      files: 1,
      // One audio file plus at most one optional projectKey field.
      fields: 1,
      parts: 2,
      fieldSize: TRANSCRIBE_FIELD_MAX_SIZE,
    },
  });

  fastify.post<{ Reply: TranscribeReply }>(
    "/voice/transcribe",
    { preHandler: requireAuth, config: { rateLimit: TRANSCRIBE_RATE_LIMIT } },
    async (request, reply) => {
      try {
        const audio = await readTranscribeRequest(request);
        const userId = getUserId(request);
        const { text, dailySecondsRemaining } = await voiceService.transcribe({
          userId,
          fileBuffer: audio.buffer,
          filename: audio.filename,
          mimetype: audio.mimetype,
          languages: recordingLanguages({ acceptLanguage: request.headers["accept-language"] }),
          signal: createRequestCloseSignal({ request, reply }),
        });

        if (!text || text.trim().length === 0) {
          throw new TranscriptionInternalError({ debugMessage: "Transcription returned empty text" });
        }

        return { text, dailySecondsRemaining };
      } catch (error) {
        // A cancellation can also surface from an SDK-internal abort while the
        // caller is still connected. Only relinquish the socket when the client
        // is genuinely gone; otherwise a response must still be written or the
        // connection would hang until the client's own deadline.
        if (error instanceof TranscriptionCancelledError) {
          if (!isClientConnectionOpen({ request, reply })) {
            reply.hijack();
            return reply;
          }

          throw new TranscriptionInvalidInputError({
            debugMessage: "Transcription cancelled before completion",
          });
        }

        if (error instanceof BadRequestError) {
          throw new TranscriptionInvalidInputError({
            debugMessage: error.debugMessage,
            nestedError: error.nestedError,
          });
        }

        if (isFileTooLargeError(error)) {
          throw new TranscriptionRequestError({
            error: error instanceof Error ? error.message : "Request file too large",
            statusCode: 413,
            nestedError: error,
          });
        }

        // Re-throw typed transcription/quota/auth errors so the global handler
        // retains their exact status/error and additive retryability metadata.
        if (error instanceof ApiError) {
          throw error;
        }
        throw new TranscriptionInternalError({
          debugMessage: "Transcription failed",
          nestedError: error,
        });
      }
    },
  );

  // COMPATIBILITY 2026-12-27 (v1.16.0): Bridges up to 1.16 still publish and reconcile project glossaries. The feature is gone, so these routes validate the request, answer empty and store nothing. Remove them with their reply types once no supported bridge calls them.
  fastify.get<{ Reply: GlossaryListReply }>("/voice/glossary", { preHandler: requireAuth }, async (request) => {
    const queryResult = glossaryListQuerySchema.safeParse(request.query);
    if (!queryResult.success) {
      throw new BadRequestError({ debugMessage: "Invalid query", nestedError: queryResult.error.issues });
    }

    return { words: [] };
  });

  fastify.post<{ Reply: GlossaryAddReply }>("/voice/glossary", { preHandler: requireAuth }, async (request) => {
    requireGlossaryWordsBody(request);
    return { added: [] };
  });

  fastify.delete<{ Reply: GlossaryRemoveReply }>("/voice/glossary", { preHandler: requireAuth }, async (request) => {
    requireGlossaryWordsBody(request);
    return { removed: 0 };
  });
};

function requireGlossaryWordsBody(request: FastifyRequest): void {
  const bodyResult = glossaryWordsBodySchema.safeParse(request.body);
  if (!bodyResult.success) {
    throw new BadRequestError({ debugMessage: "Invalid request body", nestedError: bodyResult.error.issues });
  }
}

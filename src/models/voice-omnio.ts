import { z } from "zod";
import { OmnioPrimerRole } from "../types/omnio.js";

/** Wire contract for the Omnio voice test routes. The monorepo's shared Freezed models mirror these shapes. */

export const MAX_PRIMER_ITEMS = 8;
export const MAX_PRIMER_TEXT_CHARS = 2_000;

export type OmnioAccessReply = { allowed: boolean };

export const omnioInteractionBodySchema = z.object({
  primer: z
    .array(
      z.object({
        role: z.enum(OmnioPrimerRole),
        text: z.string().min(1).max(MAX_PRIMER_TEXT_CHARS),
      }),
    )
    .max(MAX_PRIMER_ITEMS),
});

export type OmnioInteractionBody = z.infer<typeof omnioInteractionBodySchema>;
export type OmnioPrimerItem = OmnioInteractionBody["primer"][number];

export type OmnioIceServer = { urls: string[]; username?: string; credential?: string };

export type OmnioInteractionReply = {
  interactionId: string;
  webrtcUrl: string;
  iceServers: OmnioIceServer[];
  tempApiKey: string;
  expiresAt: string;
};

// The service keeps only the newest part of a longer transcript; Fastify's 1 MiB body limit bounds the rest.
export const voiceSummaryBodySchema = z.object({ transcript: z.string().min(1) });

export type VoiceSummaryBody = z.infer<typeof voiceSummaryBodySchema>;

export type VoiceSummaryReply = { summary: string; generationMs: number };

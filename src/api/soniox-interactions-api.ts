import { z } from "zod";
import {
  OMNIO_MAX_DURATION_MS,
  SonioxHistoryItemType,
  SonioxInteractionTransport,
  SonioxOpeningMode,
  SonioxToolType,
} from "../types/omnio.js";

/**
 * Validation boundary for Soniox `POST /v1/interactions` (docs.soniox.com, API reference "Create interaction").
 * Only the fields we send are modelled. Limits mirror the documented ones so a bad request fails here, not at Soniox.
 */
const sonioxHistoryItemSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal(SonioxHistoryItemType.UserInput), text: z.string(), typed: z.boolean() }),
  z.object({ type: z.literal(SonioxHistoryItemType.AgentOutput), text: z.string() }),
]);

const sonioxFunctionToolSchema = z.object({
  type: z.literal(SonioxToolType.Function),
  name: z
    .string()
    .regex(/^[a-zA-Z0-9_.-]{1,64}$/)
    .refine((name) => !name.toLowerCase().startsWith("snx_")),
  description: z.string().max(1024),
  parameters: z.record(z.string(), z.unknown()),
});

export const sonioxCreateInteractionRequestSchema = z.object({
  model: z.string().min(1),
  instructions: z.string().min(1).max(32_000),
  voice: z.string().min(1).max(128),
  tools: z.array(sonioxFunctionToolSchema).max(64).optional(),
  history: z.array(sonioxHistoryItemSchema).max(500).optional(),
  opening: z.object({ mode: z.literal(SonioxOpeningMode.User) }).optional(),
  transport: z.literal(SonioxInteractionTransport.WebRtc).optional(),
  system_events_enabled: z.boolean().optional(),
  max_duration_ms: z.number().int().min(1_000).max(OMNIO_MAX_DURATION_MS).optional(),
  client_reference_id: z.string().max(256).optional(),
});

export type SonioxCreateInteractionRequest = z.infer<typeof sonioxCreateInteractionRequestSchema>;
export type SonioxHistoryItem = z.infer<typeof sonioxHistoryItemSchema>;
export type SonioxFunctionTool = z.infer<typeof sonioxFunctionToolSchema>;

const sonioxIceServerSchema = z.object({
  urls: z.array(z.string().min(1)).min(1),
  username: z.string().optional(),
  credential: z.string().optional(),
});

// `webrtc_url` and `ice_servers` are documented as nullable for the websocket transport. We always ask for WebRTC,
// so a response without them is unusable and rejected here.
const sonioxCreateInteractionResponseSchema = z.object({
  interaction_id: z.string().min(1),
  webrtc_url: z.url({ protocol: /^https$/ }),
  ice_servers: z.array(sonioxIceServerSchema).min(1),
  temp_api_key: z.string().min(1),
  expires_at: z.iso.datetime({ offset: true }),
});

export type SonioxIceServer = z.infer<typeof sonioxIceServerSchema>;

export type SonioxCreatedInteraction = {
  interactionId: string;
  webrtcUrl: string;
  iceServers: SonioxIceServer[];
  tempApiKey: string;
  expiresAt: string;
};

/** Returns the usable WebRTC interaction, or null when the body does not match the documented response. */
export function parseSonioxCreateInteractionResponse(args: { body: unknown }): SonioxCreatedInteraction | null {
  const result = sonioxCreateInteractionResponseSchema.safeParse(args.body);
  if (!result.success) {
    return null;
  }

  return {
    interactionId: result.data.interaction_id,
    webrtcUrl: result.data.webrtc_url,
    iceServers: result.data.ice_servers,
    tempApiKey: result.data.temp_api_key,
    expiresAt: result.data.expires_at,
  };
}

const sonioxErrorBodySchema = z.object({ error_type: z.string().min(1).max(100) });

/** The documented `error_type` of a Soniox error body, for logs only. Never echoes the message or request. */
export function parseSonioxErrorType(args: { body: unknown }): string {
  const result = sonioxErrorBodySchema.safeParse(args.body);
  return result.success ? result.data.error_type : "unknown";
}

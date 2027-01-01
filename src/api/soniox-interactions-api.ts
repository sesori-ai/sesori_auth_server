import { z } from "zod";
import type { OmnioPrimerItem } from "../models/voice-omnio.js";
import {
  OMNIO_MAX_DURATION_MS,
  OMNIO_MODEL,
  OmnioPrimerRole,
  type OmnioFunctionTool,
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
type SonioxHistoryItem = z.infer<typeof sonioxHistoryItemSchema>;

/** The fields our Omnio voice session varies; everything else is fixed for every interaction. */
export type OmnioInteractionConfig = {
  instructions: string;
  voice: string;
  tools: OmnioFunctionTool[];
  primer: OmnioPrimerItem[];
  userReference: string;
};

export function toSonioxCreateInteractionRequest(args: {
  config: OmnioInteractionConfig;
}): SonioxCreateInteractionRequest {
  const { config } = args;
  const history = config.primer.map((item) => toHistoryItem({ item }));
  return {
    model: OMNIO_MODEL,
    instructions: config.instructions,
    voice: config.voice,
    tools: config.tools.map((tool) => ({ type: SonioxToolType.Function, ...tool })),
    ...(history.length > 0 ? { history } : {}),
    // D12: the user speaks first, so time to first audio measures real reply latency.
    opening: { mode: SonioxOpeningMode.User },
    transport: SonioxInteractionTransport.WebRtc,
    system_events_enabled: true,
    max_duration_ms: OMNIO_MAX_DURATION_MS,
    client_reference_id: config.userReference,
  };
}

// D13: the user's chat messages were typed; the Orchestrator's replies become the agent's own earlier output.
function toHistoryItem(args: { item: OmnioPrimerItem }): SonioxHistoryItem {
  switch (args.item.role) {
    case OmnioPrimerRole.User:
      return { type: SonioxHistoryItemType.UserInput, text: args.item.text, typed: true };
    case OmnioPrimerRole.Assistant:
      return { type: SonioxHistoryItemType.AgentOutput, text: args.item.text };
  }
}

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

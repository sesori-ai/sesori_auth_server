import type { SonioxHistoryItem } from "../api/soniox-interactions-api.js";
import type { SonioxInteractionsClient } from "../clients/soniox-interactions-client.js";
import type { OmnioInteractionReply, OmnioPrimerItem } from "../models/voice-omnio.js";
import {
  OMNIO_MAX_DURATION_MS,
  OMNIO_MODEL,
  OmnioPrimerRole,
  SonioxHistoryItemType,
  SonioxInteractionTransport,
  SonioxOpeningMode,
} from "../types/omnio.js";
import { OMNIO_INSTRUCTIONS, OMNIO_TOOLS } from "./omnio-instructions.js";

/** Builds the fixed Omnio config around the phone's primer and returns the phone's single-use connection details. */
export class OmnioInteractionService {
  readonly #client: Pick<SonioxInteractionsClient, "createInteraction">;
  readonly #voice: string;

  constructor(deps: { client: Pick<SonioxInteractionsClient, "createInteraction">; voice: string }) {
    this.#client = deps.client;
    this.#voice = deps.voice;
  }

  async createInteraction(args: { userId: string; primer: OmnioPrimerItem[] }): Promise<OmnioInteractionReply> {
    const history = args.primer.map((item) => toHistoryItem({ item }));
    const interaction = await this.#client.createInteraction({
      request: {
        model: OMNIO_MODEL,
        instructions: OMNIO_INSTRUCTIONS,
        voice: this.#voice,
        tools: OMNIO_TOOLS,
        ...(history.length > 0 ? { history } : {}),
        // D12: the user speaks first, so time to first audio measures real reply latency.
        opening: { mode: SonioxOpeningMode.User },
        transport: SonioxInteractionTransport.WebRtc,
        system_events_enabled: true,
        max_duration_ms: OMNIO_MAX_DURATION_MS,
        client_reference_id: args.userId,
      },
    });

    return {
      interactionId: interaction.interactionId,
      webrtcUrl: interaction.webrtcUrl,
      iceServers: interaction.iceServers,
      tempApiKey: interaction.tempApiKey,
      expiresAt: interaction.expiresAt,
    };
  }
}

function toHistoryItem(args: { item: OmnioPrimerItem }): SonioxHistoryItem {
  switch (args.item.role) {
    case OmnioPrimerRole.User:
      return { type: SonioxHistoryItemType.UserInput, text: args.item.text, typed: true };
    case OmnioPrimerRole.Assistant:
      return { type: SonioxHistoryItemType.AgentOutput, text: args.item.text };
  }
}

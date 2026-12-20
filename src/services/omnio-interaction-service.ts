import type { SonioxInteractionsClient } from "../clients/soniox-interactions-client.js";
import type { OmnioInteractionReply, OmnioPrimerItem } from "../models/voice-omnio.js";
import { OMNIO_INSTRUCTIONS, OMNIO_TOOLS } from "./omnio-instructions.js";

/** Pairs the phone's primer with the server-owned Omnio config (plan D9) and returns single-use connection details. */
export class OmnioInteractionService {
  readonly #client: Pick<SonioxInteractionsClient, "createInteraction">;
  readonly #voice: string;

  constructor(deps: { client: Pick<SonioxInteractionsClient, "createInteraction">; voice: string }) {
    this.#client = deps.client;
    this.#voice = deps.voice;
  }

  async createInteraction(args: { userId: string; primer: OmnioPrimerItem[] }): Promise<OmnioInteractionReply> {
    const interaction = await this.#client.createInteraction({
      config: {
        instructions: OMNIO_INSTRUCTIONS,
        voice: this.#voice,
        tools: OMNIO_TOOLS,
        primer: args.primer,
        userId: args.userId,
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

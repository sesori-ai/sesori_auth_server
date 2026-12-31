import type { SonioxInteractionsClient } from "../clients/soniox-interactions-client.js";
import { providerUserReferenceFor } from "../lib/provider-user-reference.js";
import type { OmnioInteractionReply, OmnioPrimerItem } from "../models/voice-omnio.js";
import { OMNIO_INSTRUCTIONS, OMNIO_TOOLS } from "./omnio-instructions.js";

/** Pairs the phone's primer with the server-owned Omnio config (plan D9) and returns single-use connection details. */
export class OmnioInteractionService {
  readonly #client: Pick<SonioxInteractionsClient, "createInteraction">;
  readonly #voice: string;
  readonly #pseudonymizationKey: Uint8Array;

  constructor(deps: {
    client: Pick<SonioxInteractionsClient, "createInteraction">;
    voice: string;
    pseudonymizationKey: Uint8Array;
  }) {
    this.#client = deps.client;
    this.#voice = deps.voice;
    this.#pseudonymizationKey = deps.pseudonymizationKey;
  }

  async createInteraction(args: { userId: string; primer: OmnioPrimerItem[] }): Promise<OmnioInteractionReply> {
    const interaction = await this.#client.createInteraction({
      config: {
        instructions: OMNIO_INSTRUCTIONS,
        voice: this.#voice,
        tools: OMNIO_TOOLS,
        primer: args.primer,
        userReference: providerUserReferenceFor({
          userId: args.userId,
          pseudonymizationKey: this.#pseudonymizationKey,
        }),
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

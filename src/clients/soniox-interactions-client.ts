import {
  parseSonioxCreateInteractionResponse,
  parseSonioxErrorType,
  sonioxCreateInteractionRequestSchema,
  toSonioxCreateInteractionRequest,
  type OmnioInteractionConfig,
  type SonioxCreatedInteraction,
} from "../api/soniox-interactions-api.js";
import { BadGatewayError, InternalServerError, safeErrorType } from "../lib/errors.js";
import { SONIOX_REST_URL_BY_REGION, SonioxRegion } from "../types/transcription.js";

const CREATE_INTERACTION_TIMEOUT_MS = 10_000;

/** Creates Soniox Omnio interactions with the project key. Only the composition root picks the base URL. */
export class SonioxInteractionsClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;

  constructor(args: { apiKey: string; baseUrl: string; fetchFn?: typeof fetch }) {
    this.#apiKey = args.apiKey;
    this.#baseUrl = args.baseUrl;
    this.#fetch = args.fetchFn ?? fetch;
  }

  async createInteraction(args: { config: OmnioInteractionConfig }): Promise<SonioxCreatedInteraction> {
    const requestResult = sonioxCreateInteractionRequestSchema.safeParse(
      toSonioxCreateInteractionRequest({ config: args.config }),
    );
    if (!requestResult.success) {
      throw new InternalServerError({
        debugMessage: "Omnio interaction request does not match the Soniox limits",
        nestedError: requestResult.error.issues,
      });
    }

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}/v1/interactions`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.#apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(requestResult.data),
        signal: AbortSignal.timeout(CREATE_INTERACTION_TIMEOUT_MS),
      });
    } catch (error) {
      // Only the error's type: a network error's message is not ours to log.
      throw new BadGatewayError({
        debugMessage: `Soniox create interaction request failed (${safeErrorType({ error })})`,
      });
    }

    const body = await readJson({ response });
    if (response.status !== 201) {
      throw new BadGatewayError({
        debugMessage: `Soniox create interaction answered ${response.status} (${parseSonioxErrorType({ body })})`,
      });
    }

    const interaction = parseSonioxCreateInteractionResponse({ body });
    if (!interaction) {
      throw new BadGatewayError({ debugMessage: "Soniox create interaction response is malformed" });
    }

    return interaction;
  }
}

/**
 * Omnio exists only in Soniox's US region, and the key must belong to that region's project (AGENTS.md, Soniox
 * invariant 1). Anywhere else the Omnio routes stay unregistered rather than calling a region that answers 403.
 */
export function createSonioxInteractionsClient(args: {
  apiKey: string | undefined;
  region: SonioxRegion;
}): SonioxInteractionsClient | null {
  if (args.apiKey === undefined) {
    console.log("[Omnio] Routes disabled: no Soniox key is configured");
    return null;
  }

  if (args.region !== SonioxRegion.Us) {
    console.log(`[Omnio] Routes disabled: Omnio is US-only and SONIOX_REGION is ${args.region}`);
    return null;
  }

  return new SonioxInteractionsClient({ apiKey: args.apiKey, baseUrl: SONIOX_REST_URL_BY_REGION[SonioxRegion.Us] });
}

async function readJson(args: { response: Response }): Promise<unknown> {
  try {
    return await args.response.json();
  } catch {
    return null;
  }
}

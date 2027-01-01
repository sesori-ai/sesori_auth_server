import { createRemoteJWKSet, jwtVerify } from "jose";
import jwt from "jsonwebtoken";
import { z } from "zod";
import type { OAuthExchangeParams, OAuthIdentity, OAuthTokens } from "../../types/oauth.js";
import { BadGatewayError } from "../../lib/errors.js";
import { OAuthClient } from "./oauth-client.js";

const APPLE_ISSUER = "https://appleid.apple.com";
const APPLE_JWKS_URI = "https://appleid.apple.com/auth/keys";

const REVOKE_ENDPOINT = "https://appleid.apple.com/auth/revoke";
const REVOCATION_TIMEOUT_MS = 3_000;

const tokenResponseSchema = z.object({
  id_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
});

const idTokenPayloadSchema = z.object({
  iss: z.literal(APPLE_ISSUER),
  aud: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  sub: z.string().min(1),
  email: z.email().optional(),
  exp: z.number().int().positive(),
});

type AppleClientConfig = {
  teamId: string;
  keyId: string;
  privateKey: string;
};

/** Ends Sesori's access to an Apple account; tests substitute a fake. */
export interface AppleAccessRevoker {
  exchangeNativeCode(args: { code: string; clientId: string }): Promise<string | null>;
  revoke(args: { refreshToken: string; clientId: string }): Promise<void>;
}

export class AppleClient extends OAuthClient implements AppleAccessRevoker {
  protected readonly tokenEndpoint = "https://appleid.apple.com/auth/token";
  readonly #jwks = createRemoteJWKSet(new URL(APPLE_JWKS_URI));
  readonly #teamId: string;
  readonly #keyId: string;
  readonly #privateKey: string;

  constructor(config: AppleClientConfig) {
    super();
    this.#teamId = config.teamId;
    this.#keyId = config.keyId;
    this.#privateKey = config.privateKey.replace(/\\n/g, "\n");
  }

  protected async exchangeCode(params: OAuthExchangeParams): Promise<OAuthTokens> {
    const clientSecret = this.#createClientSecret(params.clientId);
    const json = await this.fetchTokenEndpoint(params, {
      extraParams: {
        grant_type: "authorization_code",
        client_secret: clientSecret,
      },
    });

    const result = tokenResponseSchema.safeParse(json);
    if (!result.success) {
      throw new BadGatewayError({ debugMessage: "INVALID_TOKEN_RESPONSE" });
    }

    return { token: result.data.id_token, refreshToken: result.data.refresh_token };
  }

  /** The refresh token behind the code an iPhone or iPad got from the system sheet. */
  async exchangeNativeCode(args: { code: string; clientId: string }): Promise<string | null> {
    const json = await this.#post({
      endpoint: this.tokenEndpoint,
      params: { grant_type: "authorization_code", code: args.code },
      clientId: args.clientId,
    }).then((response) => response.json());
    return tokenResponseSchema.safeParse(json).data?.refresh_token ?? null;
  }

  async revoke(args: { refreshToken: string; clientId: string }): Promise<void> {
    await this.#post({
      endpoint: REVOKE_ENDPOINT,
      params: { token: args.refreshToken, token_type_hint: "refresh_token" },
      clientId: args.clientId,
    });
  }

  async #post(args: { endpoint: string; params: Record<string, string>; clientId: string }): Promise<Response> {
    const response = await fetch(args.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        ...args.params,
        client_id: args.clientId,
        client_secret: this.#createClientSecret(args.clientId),
      }).toString(),
      signal: AbortSignal.timeout(REVOCATION_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new BadGatewayError({ debugMessage: `APPLE_REQUEST_FAILED status=${response.status}` });
    }
    return response;
  }

  protected async resolveIdentity(tokens: OAuthTokens, params: OAuthExchangeParams): Promise<OAuthIdentity> {
    const { payload } = await jwtVerify(tokens.token, this.#jwks, {
      issuer: APPLE_ISSUER,
      audience: params.clientId,
    });

    const result = idTokenPayloadSchema.safeParse(payload);
    if (!result.success) {
      throw new BadGatewayError({ debugMessage: "INVALID_APPLE_ID_TOKEN_PAYLOAD" });
    }

    return {
      providerUserId: result.data.sub,
      providerUsername: result.data.email ?? null,
      email: result.data.email ?? null,
    };
  }

  #createClientSecret(clientId: string): string {
    const now = Math.floor(Date.now() / 1000);

    return jwt.sign(
      {
        iss: this.#teamId,
        iat: now,
        exp: now + 300,
        aud: APPLE_ISSUER,
        sub: clientId,
      },
      this.#privateKey,
      {
        algorithm: "ES256",
        keyid: this.#keyId,
      },
    );
  }
}

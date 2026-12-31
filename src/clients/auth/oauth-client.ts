import type { OAuthExchangeParams, OAuthIdentity, OAuthTokens } from "../../types/oauth.js";
import { BadGatewayError } from "../../lib/errors.js";

/**
 * Template method for OAuth2 authorization code flows.
 * authenticate() enforces the two-step sequence: exchangeCode → resolveIdentity.
 * Subclasses implement exchangeCode (provider-specific token retrieval + schema validation)
 * and resolveIdentity (normalize provider data into OAuthIdentity).
 * fetchTokenEndpoint provides the shared HTTP plumbing for the token exchange POST.
 */
export abstract class OAuthClient {
  protected abstract readonly tokenEndpoint: string;

  async authenticate(params: OAuthExchangeParams): Promise<OAuthIdentity> {
    return (await this.authenticateForDeletion(params)).identity;
  }

  /** Also returns what is needed to revoke Sesori's access at the provider, when it offers that. */
  async authenticateForDeletion(
    params: OAuthExchangeParams,
  ): Promise<{ identity: OAuthIdentity; refreshToken: string | null }> {
    const tokens = await this.exchangeCode(params);
    return { identity: await this.resolveIdentity(tokens, params), refreshToken: tokens.refreshToken ?? null };
  }

  protected abstract exchangeCode(params: OAuthExchangeParams): Promise<OAuthTokens>;

  protected async fetchTokenEndpoint(
    params: OAuthExchangeParams,
    options?: { extraParams?: Record<string, string>; headers?: Record<string, string> },
  ): Promise<Record<string, unknown>> {
    const bodyParams: Record<string, string> = {
      code: params.code,
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
      ...options?.extraParams,
    };
    if (params.clientSecret !== undefined) {
      bodyParams.client_secret = params.clientSecret;
    }
    const body = new URLSearchParams(bodyParams);

    const response = await fetch(this.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...options?.headers },
      body: body.toString(),
    });

    if (!response.ok) {
      throw new BadGatewayError({ debugMessage: "TOKEN_EXCHANGE_FAILED" });
    }

    const json = await response.json();
    if (json.error) {
      throw new BadGatewayError({ debugMessage: `TOKEN_EXCHANGE_REJECTED: ${oauthErrorCode({ error: json.error })}` });
    }

    return json as Record<string, unknown>;
  }

  protected abstract resolveIdentity(tokens: OAuthTokens, params: OAuthExchangeParams): Promise<OAuthIdentity>;
}

/** OAuth error codes are short names such as `invalid_grant`. Anything else a provider writes there is not logged. */
function oauthErrorCode(args: { error: unknown }): string {
  return typeof args.error === "string" && /^[a-z_]{1,64}$/.test(args.error) ? args.error : "unknown";
}

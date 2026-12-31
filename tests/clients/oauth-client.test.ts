import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OAuthClient } from "../../src/clients/auth/oauth-client.js";
import type { OAuthExchangeParams, OAuthIdentity, OAuthTokens } from "../../src/types/oauth.js";

class TestOAuthClient extends OAuthClient {
  protected readonly tokenEndpoint = "https://provider.invalid/token";

  protected async exchangeCode(params: OAuthExchangeParams): Promise<OAuthTokens> {
    await this.fetchTokenEndpoint(params);
    throw new Error("The exchange should have been rejected");
  }

  protected async resolveIdentity(): Promise<OAuthIdentity> {
    throw new Error("The exchange should have been rejected");
  }
}

describe("OAuthClient rejected exchange", () => {
  for (const { error, logged } of [
    { error: "bad_verification_code", logged: "bad_verification_code" },
    { error: "Free text from the provider", logged: "unknown" },
    { error: { detail: "nested" }, logged: "unknown" },
  ]) {
    it(`names ${JSON.stringify(error)} as ${logged}`, async (t) => {
      t.mock.method(globalThis, "fetch", async () => Response.json({ error }));

      await assert.rejects(
        new TestOAuthClient().authenticate({
          code: "code",
          clientId: "client",
          redirectUri: "https://app.invalid/callback",
          codeVerifier: "verifier",
        }),
        { debugMessage: `TOKEN_EXCHANGE_REJECTED: ${logged}` },
      );
    });
  }
});

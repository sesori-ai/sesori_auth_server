import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { OAuthClientType } from "../../src/models/api.js";
import { AccountStatus } from "../../src/types/account.js";
import { OAuthProviderName, type OAuthExchangeParams, type OAuthTokens } from "../../src/types/oauth.js";
import { readConfirmationToken } from "../helpers/confirmation-page.js";
import { FakeOAuthClient } from "../helpers/fake-oauth-client.js";
import { createTestApp, type TestContext } from "../helpers/setup.js";

/** Accepts codes like `maya.1` (account `maya`), and refuses every other code as a provider would. */
class AccountPerCodeClient extends FakeOAuthClient {
  protected override async exchangeCode(params: OAuthExchangeParams): Promise<OAuthTokens> {
    if (!params.code.includes(".")) {
      throw new Error("bad code");
    }
    return { token: params.code.split(".")[0] };
  }

  protected override async resolveIdentity(tokens: OAuthTokens) {
    return { providerUserId: tokens.token, providerUsername: tokens.token, email: null };
  }
}

for (const provider of Object.values(OAuthProviderName)) {
  describe(`confirmation page (${provider})`, () => {
    let ctx: TestContext;

    before(async () => {
      const client = new AccountPerCodeClient({ providerUserId: "", providerUsername: "", email: null });
      ctx = await createTestApp({ githubClient: client, googleClient: client, appleClient: client });
    });

    after(() => ctx.cleanup());

    async function startSignIn() {
      const sessionToken = randomBytes(32).toString("hex");
      const init = await ctx.app.inject({
        method: "POST",
        url: `/auth/${provider}/init`,
        headers: { "x-sesori-session-token": sessionToken },
        payload: { clientType: OAuthClientType.AppIOS },
      });
      const { state } = init.json<{ state: string }>();
      const form = (fields: Record<string, string>) => new URLSearchParams({ state, ...fields }).toString();
      const formHeaders = { "content-type": "application/x-www-form-urlencoded" };
      return {
        comeBack: (code: string) =>
          ctx.app.inject(
            provider === OAuthProviderName.Apple
              ? { method: "POST", url: "/auth/apple/callback", headers: formHeaders, payload: form({ code }) }
              : { method: "GET", url: `/auth/${provider}/callback?${form({ code })}` },
          ),
        press: (action: "confirm" | "deny", confirmationToken?: string) =>
          ctx.app.inject({
            method: "POST",
            url: `/auth/${provider}/callback/confirm`,
            headers: formHeaders,
            payload: form(confirmationToken === undefined ? { action } : { action, confirmationToken }),
          }),
        status: () => ctx.pendingAuthStore.getSessionByState(state)?.status,
        result: async () =>
          (
            await ctx.app.inject({
              method: "GET",
              url: "/auth/session/status",
              headers: { "x-sesori-session-token": sessionToken },
            })
          ).json<{ status: string; accountStatus: AccountStatus; user: { providerUserId: string } }>(),
      };
    }

    it("needs the value of the page for both buttons", async () => {
      const signIn = await startSignIn();
      const early = await signIn.press("deny", "0".repeat(64));
      assert.equal(early.statusCode, 400);
      assert.equal(signIn.status(), "pending");

      const page = await signIn.comeBack("maya.1");
      assert.equal(page.headers["cache-control"], "no-store");
      assert.equal(page.headers["content-security-policy"], "frame-ancestors 'none'");
      for (const action of ["confirm", "deny"] as const) {
        for (const value of [undefined, "", "short", "0".repeat(64)]) {
          assert.equal((await signIn.press(action, value)).statusCode, 400);
          assert.equal(signIn.status(), "awaiting_confirmation");
        }
      }

      assert.match((await signIn.press("confirm", readConfirmationToken(page.body))).body, /Sign-in confirmed/);
      assert.equal((await signIn.result()).user.providerUserId, "maya");
    });

    it("shows the same page again on a reload", async () => {
      const signIn = await startSignIn();
      const page = await signIn.comeBack("maya.2");
      assert.equal((await signIn.comeBack("maya.2")).body, page.body);
      assert.match((await signIn.press("deny", readConfirmationToken(page.body))).body, /Sign-in cancelled/);
      assert.equal(signIn.status(), "denied");
    });

    it("shows no page for an unknown code and keeps the one already shown", async () => {
      const signIn = await startSignIn();
      const page = await signIn.comeBack("maya.3");
      const unknown = await signIn.comeBack("unknown");
      assert.equal(unknown.statusCode, 502);
      assert.ok(!unknown.body.includes("confirmationToken"));
      assert.match((await signIn.press("confirm", readConfirmationToken(page.body))).body, /Sign-in confirmed/);
    });

    it("uses the account picked last, and only its page", async () => {
      const signIn = await startSignIn();
      const first = await signIn.comeBack("known.1");
      const second = await signIn.comeBack(`picked-${provider}.1`);
      const old = await signIn.press("confirm", readConfirmationToken(first.body));
      assert.equal(old.statusCode, 400);
      assert.match(old.body, /This page is out of date/);

      await signIn.press("confirm", readConfirmationToken(second.body));
      const result = await signIn.result();
      assert.equal(result.user.providerUserId, `picked-${provider}`);
      assert.equal(result.accountStatus, AccountStatus.Created);
    });

    it("keeps one page when the same return arrives twice at once", async () => {
      const signIn = await startSignIn();
      const pages = await Promise.all([signIn.comeBack("maya.4"), signIn.comeBack("maya.4")]);
      assert.equal(pages[0].body, pages[1].body);
      assert.match((await signIn.press("confirm", readConfirmationToken(pages[0].body))).body, /Sign-in confirmed/);
    });
  });
}

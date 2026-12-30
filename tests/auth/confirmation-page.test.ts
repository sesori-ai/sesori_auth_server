import { after, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { z } from "zod";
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
    return { token: params.code.slice(0, params.code.lastIndexOf(".")) };
  }

  protected override async resolveIdentity(tokens: OAuthTokens) {
    const email = tokens.token.includes("@") ? tokens.token : null;
    return { providerUserId: tokens.token, providerUsername: tokens.token || null, email };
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

    async function startSignIn(clientType = OAuthClientType.AppIOS) {
      const sessionToken = randomBytes(32).toString("hex");
      const init = await ctx.app.inject({
        method: "POST",
        url: `/auth/${provider}/init`,
        headers: { "x-sesori-session-token": sessionToken },
        payload: { clientType },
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
          ).json<{
            status: string;
            accessToken: string;
            accountStatus: AccountStatus;
            user: { providerUserId: string };
          }>(),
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

    it("names the account, and writes it as text", async () => {
      const address = `maya+${provider}@example.com`;
      assert.ok((await (await startSignIn()).comeBack(`${address}.1`)).body.includes(`<strong>${address}</strong>`));

      const signIn = await startSignIn();
      const page = await signIn.comeBack('<b>"maya".1');
      assert.ok(page.body.includes("Signing in as <strong>&lt;b&gt;&quot;maya&quot;</strong>"));
      assert.equal((await signIn.comeBack('<b>"maya".1')).body, page.body);
    });

    it("leaves the account line out when the provider gives neither address nor name", async () => {
      const page = await (await startSignIn()).comeBack(".1");
      assert.match(page.body, /One more step/);
      assert.equal(page.body.includes("Signing in as"), false);
    });

    it("hands over a full-length access token however late Confirm comes", async () => {
      const signIn = await startSignIn();
      const token = readConfirmationToken((await signIn.comeBack("maya.6")).body);
      mock.timers.enable({ apis: ["Date"], now: Date.now() + 14 * 60 * 1000 });
      try {
        await signIn.press("confirm", token);
        const { accessToken } = await signIn.result();
        const { exp } = z
          .object({ exp: z.number() })
          .parse(JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString()));
        assert.equal(exp, Math.floor(Date.now() / 1000) + 15 * 60);
      } finally {
        mock.timers.reset();
      }
    });

    it("opens only the phone apps, and with a link that carries nothing", async () => {
      const link = 'href="com.sesori.app:/signed-in"';
      for (const [clientType, message, opens] of [
        [OAuthClientType.AppIOS, "Go back to Sesori to continue.", true],
        [OAuthClientType.AppAndroid, "Go back to Sesori to continue.", true],
        [OAuthClientType.AppMacOS, "Go back to the Sesori app.", false],
        [OAuthClientType.BridgeLinux, "Go back to your terminal.", false],
        [OAuthClientType.App, "Go back to Sesori to continue.", false],
      ] as const) {
        const signIn = await startSignIn(clientType);
        const token = readConfirmationToken((await signIn.comeBack("maya.5")).body);
        const confirmed = await signIn.press("confirm", token);
        assert.ok(confirmed.body.includes(message));
        assert.equal(confirmed.body.includes(link), opens);
        assert.equal((await signIn.press("confirm", token)).body, confirmed.body);
      }
    });
  });
}

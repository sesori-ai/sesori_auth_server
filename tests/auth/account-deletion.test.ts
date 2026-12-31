import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import argon2 from "argon2";
import { type Document, ObjectId } from "mongodb";
import { AppleClient } from "../../src/clients/auth/apple-client.js";
import { UnauthenticatedError } from "../../src/lib/errors.js";
import { OAuthClientType } from "../../src/models/api.js";
import type { AppleNativeVerifier } from "../../src/services/apple-native-verifier.js";
import { AuthDbCollection, MongoDbDatabase } from "../../src/types/mongo.js";
import {
  type OAuthExchangeParams,
  type OAuthIdentity,
  OAuthProviderName,
  type OAuthTokens,
} from "../../src/types/oauth.js";
import { readConfirmationToken } from "../helpers/confirmation-page.js";
import { FakeOAuthClient } from "../helpers/fake-oauth-client.js";
import { createTestApp, type TestContext, type TestUser } from "../helpers/setup.js";

const MINUTE_MS = 60_000;

/** The code is the account that signs in. Each code works once, as at a real provider. */
class AccountPerCodeClient extends FakeOAuthClient {
  readonly #used = new Set<string>();

  protected override async exchangeCode(params: OAuthExchangeParams): Promise<OAuthTokens> {
    if (params.code === "bad" || this.#used.has(params.code)) {
      throw new TypeError(`refused ${params.code}`);
    }
    this.#used.add(params.code);
    return { token: params.code, refreshToken: `refresh-${params.code}` };
  }

  protected override async resolveIdentity(tokens: OAuthTokens): Promise<OAuthIdentity> {
    return { providerUserId: tokens.token, providerUsername: "someone", email: null };
  }
}

describe("deleting an account from the apps", () => {
  let ctx: TestContext;
  let now: number;
  let exchangeNativeCode: (args: { code: string; clientId: string }) => Promise<string | null>;
  let revoke: (args: { refreshToken: string; clientId: string }) => Promise<void>;
  let warnings: ReturnType<typeof mock.method>;

  beforeEach(async () => {
    now = Date.now();
    exchangeNativeCode = async ({ code }) => `refresh-${code}`;
    revoke = async () => undefined;
    warnings = mock.method(console, "warn", () => undefined);
    mock.method(console, "info", () => undefined);
    const client = new AccountPerCodeClient({ providerUserId: "", providerUsername: "", email: null });
    const verifier: Pick<AppleNativeVerifier, "verifyIdToken"> = {
      verifyIdToken: async (idToken) => {
        if (idToken === "bad") {
          throw new UnauthenticatedError();
        }
        return { providerUserId: idToken, providerUsername: null, email: null };
      },
    };
    ctx = await createTestApp({
      githubClient: client,
      googleClient: client,
      appleClient: client,
      appleNativeVerifier: verifier as AppleNativeVerifier,
      appleAccess: {
        exchangeNativeCode: (args) => exchangeNativeCode(args),
        revoke: (args) => revoke(args),
      },
      deletionProofClock: () => now,
      configOverrides: { PENDING_AUTH_POLL_TIMEOUT_MS: 100 },
    });
  });

  afterEach(async () => {
    mock.restoreAll();
    await ctx.cleanup();
  });

  const collection = (name: AuthDbCollection) => ctx.dbAccessor.getCollection<Document>(MongoDbDatabase.Auth, name);
  const userCount = () => collection(AuthDbCollection.Users).countDocuments();
  const exists = async (user: TestUser) =>
    (await collection(AuthDbCollection.Users).countDocuments({ _id: new ObjectId(user.userId) })) === 1;

  const post = (args: { user: TestUser; path: string; payload: object; headers?: Record<string, string> }) =>
    ctx.app.inject({
      method: "POST",
      url: `/auth/account-deletion${args.path}`,
      // Loopback has no rate limit.
      remoteAddress: "203.0.113.7",
      headers: { authorization: `Bearer ${args.user.accessToken}`, ...args.headers },
      payload: args.payload,
    });
  const remove = (args: { user: TestUser; deletionPass: string }) =>
    post({ user: args.user, path: "", payload: { deletionPass: args.deletionPass } });

  async function startInBrowser(args: { user: TestUser; clientType?: OAuthClientType; device?: object }) {
    const sessionToken = randomBytes(32).toString("hex");
    const response = await post({
      user: args.user,
      path: "/browser",
      headers: { "x-sesori-session-token": sessionToken },
      payload: { clientType: args.clientType ?? OAuthClientType.AppIOS, device: args.device },
    });
    assert.equal(response.statusCode, 200);
    const authUrl = new URL(response.json<{ authUrl: string }>().authUrl);
    const state = authUrl.searchParams.get("state") ?? "";
    const form = (fields: Record<string, string>) => new URLSearchParams({ state, ...fields }).toString();
    const headers = { "content-type": "application/x-www-form-urlencoded" };
    const { provider } = args.user;
    return {
      reply: response.json<{ authUrl: string; expiresIn: number }>(),
      authUrl,
      sessionToken,
      comeBack: (fields: Record<string, string>) =>
        ctx.app.inject(
          provider === OAuthProviderName.Apple
            ? { method: "POST", url: "/auth/apple/callback", headers, payload: form(fields) }
            : { method: "GET", url: `/auth/${provider}/callback?${form(fields)}` },
        ),
      press: (action: "confirm" | "deny", confirmationToken: string) =>
        ctx.app.inject({
          method: "POST",
          url: `/auth/${provider}/callback/confirm`,
          headers,
          payload: form({ action, confirmationToken }),
        }),
      status: (user: TestUser = args.user) =>
        ctx.app.inject({
          method: "GET",
          url: "/auth/account-deletion/browser/status",
          headers: { authorization: `Bearer ${user.accessToken}`, "x-sesori-session-token": sessionToken },
        }),
    };
  }

  async function passFromBrowser(args: { user: TestUser }): Promise<string> {
    const proof = await startInBrowser(args);
    const page = await proof.comeBack({ code: args.user.providerUserId });
    await proof.press("confirm", readConfirmationToken(page.body));
    return (await proof.status()).json<{ deletionPass: string }>().deletionPass;
  }

  for (const provider of Object.values(OAuthProviderName)) {
    it(`deletes after signing in again in the browser (${provider})`, async () => {
      const user = await ctx.createUser({ provider });
      const other = await ctx.createUser({ provider });
      const proof = await startInBrowser({
        user,
        device: { name: "Made-up <phone>", osVersion: "iOS 26.1", appVersion: "2.0.3" },
      });
      assert.deepEqual(Object.keys(proof.reply).sort(), ["authUrl", "expiresIn"]);
      assert.equal(proof.reply.expiresIn, 600);
      assert.deepEqual((await proof.status()).json(), { status: "pending" });

      const page = await proof.comeBack({ code: user.providerUserId });
      assert.equal(page.statusCode, 200);
      assert.equal(page.headers["cache-control"], "no-store");
      for (const text of [
        "<title>Delete your account?</title>",
        "<h1>Delete your account?</h1>",
        "You can't undo this.",
        "Made-up &lt;phone&gt;",
        `Sesori account: <strong>testuser_${user.userId}</strong>`,
        "Only continue if you just started this on the device above.",
        ">Delete account</button>",
        ">Cancel</button>",
      ]) {
        assert.ok(page.body.includes(text), text);
      }
      const reloaded = await proof.comeBack({ code: user.providerUserId });
      assert.equal(reloaded.body, page.body);
      assert.deepEqual((await proof.status()).json(), { status: "pending" }, "signing in alone proves nothing yet");

      const waiting = proof.status();
      const confirmed = await proof.press("confirm", readConfirmationToken(page.body));
      assert.ok(confirmed.body.includes("<h1>Confirmed</h1>"));
      assert.ok(confirmed.body.includes("Go back to Sesori to finish."));
      assert.ok(confirmed.body.includes("com.sesori.app:/signed-in"));
      const complete = (await waiting).json<{ status: string; deletionPass: string; expiresIn: number }>();
      assert.equal(complete.status, "complete");
      assert.equal(complete.expiresIn, 600);
      assert.ok(!confirmed.body.includes(complete.deletionPass));
      assert.deepEqual((await proof.status()).json(), complete, "a lost answer can be read again");
      assert.ok(await exists(user));

      const deleted = await remove({ user, deletionPass: complete.deletionPass });
      assert.equal(deleted.statusCode, 200);
      assert.deepEqual(deleted.json(), {
        status: "deleted",
        appleAccess: provider === OAuthProviderName.Apple ? "removed" : "not_applicable",
      });
      assert.ok(!(await exists(user)));
      assert.ok(await exists(other));
    });
  }

  it("lets the person choose the account at GitHub and Google", async () => {
    for (const provider of [OAuthProviderName.Github, OAuthProviderName.Google]) {
      const { authUrl } = await startInBrowser({ user: await ctx.createUser({ provider }) });
      assert.equal(authUrl.searchParams.get("prompt"), "select_account");
      assert.equal(authUrl.searchParams.get("access_type"), null);
    }
  });

  it("refuses another account and creates none", async () => {
    const user = await ctx.createUser();
    const other = await ctx.createUser();
    for (const code of [other.providerUserId, "unknown-person"]) {
      const before = await userCount();
      const proof = await startInBrowser({ user });
      const page = await proof.comeBack({ code });
      assert.ok(page.body.includes("<h1>That's a different account</h1>") || page.body.includes("That&#39;s"));
      assert.ok(page.body.includes("Go back to Sesori and sign in with the right one."));
      assert.ok(!page.body.includes("confirmationToken"));
      assert.deepEqual((await proof.status()).json(), { status: "different_account" });
      assert.equal(await userCount(), before);
    }
  });

  it("ends without a pass after Cancel, a refusal at the provider and a failed sign-in", async () => {
    const user = await ctx.createUser();

    const cancelled = await startInBrowser({ user });
    const token = readConfirmationToken((await cancelled.comeBack({ code: user.providerUserId })).body);
    const page = await cancelled.press("deny", token);
    assert.ok(page.body.includes("<h1>Not deleted</h1>") && page.body.includes("Your account is still there."));
    assert.deepEqual((await cancelled.status()).json(), { status: "denied" });
    await cancelled.press("confirm", token);
    assert.deepEqual((await cancelled.status()).json(), { status: "denied" }, "Cancel is final");

    const refused = await startInBrowser({ user });
    await refused.comeBack({ error: "access_denied" });
    assert.deepEqual((await refused.status()).json(), { status: "denied" });

    const failed = await startInBrowser({ user });
    assert.equal((await failed.comeBack({ code: "bad" })).statusCode, 502);
    assert.deepEqual((await failed.status()).json(), { status: "error" });
    assert.ok(await exists(user));
  });

  it("needs the page's own value for the button, and shows the result only to the account", async () => {
    const user = await ctx.createUser();
    const other = await ctx.createUser();
    const proof = await startInBrowser({ user });

    assert.equal((await proof.press("confirm", "0".repeat(64))).statusCode, 400);
    await proof.comeBack({ code: user.providerUserId });
    assert.equal((await proof.press("confirm", "0".repeat(64))).statusCode, 400);
    assert.deepEqual((await proof.status()).json(), { status: "pending" });
    assert.deepEqual((await proof.status(other)).json(), { status: "expired" });
  });

  it("never gives sign-in tokens for the session token of a deletion", async () => {
    const user = await ctx.createUser();
    const proof = await startInBrowser({ user });
    const page = await proof.comeBack({ code: user.providerUserId });
    await proof.press("confirm", readConfirmationToken(page.body));

    const response = await ctx.app.inject({
      method: "GET",
      url: "/auth/session/status",
      headers: { "x-sesori-session-token": proof.sessionToken },
    });

    assert.equal(response.statusCode, 404);
  });

  it("is over after 10 minutes, for the proof and for the pass", async () => {
    const user = await ctx.createUser();
    const proof = await startInBrowser({ user });
    const deletionPass = await passFromBrowser({ user });
    now += 10 * MINUTE_MS;

    assert.deepEqual((await proof.status()).json(), { status: "expired" });
    assert.equal((await proof.comeBack({ code: "another-code" })).statusCode, 410);
    const response = await remove({ user, deletionPass });
    assert.equal(response.statusCode, 403);
    assert.deepEqual(response.json(), { error: "deletion_pass_invalid" });
    assert.ok(await exists(user));
  });

  it("refuses the pass of another account", async () => {
    const user = await ctx.createUser();
    const other = await ctx.createUser();
    const deletionPass = await passFromBrowser({ user });

    assert.equal((await remove({ user: other, deletionPass })).statusCode, 403);
    assert.equal((await remove({ user, deletionPass: "made-up" })).statusCode, 403);
    assert.ok((await exists(user)) && (await exists(other)));
  });

  it("answers a repeated request the same, whatever the pass", async () => {
    const user = await ctx.createUser();
    const deletionPass = await passFromBrowser({ user });

    const both = await Promise.all([remove({ user, deletionPass }), remove({ user, deletionPass })]);
    both.push(await remove({ user, deletionPass: "lost" }));

    for (const response of both) {
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { status: "deleted", appleAccess: "not_applicable" });
    }
    assert.equal(await collection(AuthDbCollection.AccountDeletions).countDocuments(), 1);
  });

  it("never says that the account is still there once it is deleted", async () => {
    const user = await ctx.createUser();
    const finished = await startInBrowser({ user });
    const page = await finished.comeBack({ code: user.providerUserId });
    await finished.press("confirm", readConfirmationToken(page.body));
    const { deletionPass } = (await finished.status()).json<{ deletionPass: string }>();
    const failing = await startInBrowser({ user });
    const refused = await startInBrowser({ user });
    const cancelling = await startInBrowser({ user });
    mock.method(AccountPerCodeClient.prototype, "authenticateForDeletion", async () => ({
      identity: { providerUserId: user.providerUserId, providerUsername: null, email: null },
      refreshToken: null,
    }));
    const token = readConfirmationToken((await cancelling.comeBack({ code: "again" })).body);
    mock.restoreAll();
    mock.method(console, "warn", () => undefined);
    await remove({ user, deletionPass });

    for (const response of [
      await failing.comeBack({ code: "bad" }),
      await failing.comeBack({ code: "bad" }),
      await refused.comeBack({ error: "access_denied" }),
      await cancelling.press("deny", "0".repeat(64)),
      await cancelling.press("deny", token),
      await finished.comeBack({ code: user.providerUserId }),
    ]) {
      assert.equal(response.statusCode, 200);
      assert.ok(response.body.includes("<h1>Account deleted</h1>"), response.body);
      assert.ok(!response.body.includes("still there") && !response.body.includes("<form"));
    }
  });

  it("keeps the pass usable when the deletion couldn't be recorded", async () => {
    mock.method(console, "error", () => undefined);
    const user = await ctx.createUser();
    const deletionPass = await passFromBrowser({ user });
    const failing = mock.method(ctx.accountDeletionService, "deleteAccount", async () => {
      throw new TypeError("database went away");
    });

    assert.equal((await remove({ user, deletionPass })).statusCode, 500);
    failing.mock.restore();
    assert.ok(await exists(user));
    assert.equal((await remove({ user, deletionPass })).statusCode, 200);
    assert.ok(!(await exists(user)));
  });

  describe("on an iPhone or iPad", () => {
    const prove = (args: { user: TestUser; idToken?: string; authorizationCode?: string }) =>
      post({
        user: args.user,
        path: "/apple",
        payload: {
          idToken: args.idToken ?? args.user.providerUserId,
          nonce: "nonce",
          authorizationCode: args.authorizationCode,
        },
      });

    it("exchanges Apple's code and revokes the access after the deletion was recorded", async () => {
      const user = await ctx.createUser({ provider: "apple" });
      const revoked: object[] = [];
      revoke = async (args) => {
        assert.ok(!(await exists(user)));
        revoked.push(args);
      };

      const proof = await prove({ user, authorizationCode: "code" });
      assert.equal(proof.statusCode, 200);
      const { deletionPass } = proof.json<{ deletionPass: string }>();
      const first = await remove({ user, deletionPass });

      assert.deepEqual(first.json(), { status: "deleted", appleAccess: "removed" });
      assert.deepEqual((await remove({ user, deletionPass })).json(), first.json());
      assert.deepEqual(revoked, [{ refreshToken: "refresh-code", clientId: process.env.APPLE_IOS_CLIENT_ID }]);
      const stored = JSON.stringify(await collection(AuthDbCollection.AccountDeletions).find().toArray());
      assert.ok(!stored.includes("refresh-code"));
    });

    it("deletes anyway when Apple is down, and logs only the type of the error", async () => {
      const user = await ctx.createUser({ provider: "apple" });
      let attempts = 0;
      revoke = async ({ refreshToken }) => {
        attempts += 1;
        throw new TypeError(`no answer for ${refreshToken}`);
      };

      const { deletionPass } = (await prove({ user, authorizationCode: "code" })).json<{ deletionPass: string }>();
      const response = await remove({ user, deletionPass });

      assert.deepEqual(response.json(), { status: "deleted", appleAccess: "not_removed" });
      assert.equal(attempts, 2);
      assert.ok(!(await exists(user)));
      const logged = JSON.stringify(warnings.mock.calls.map((call) => call.arguments));
      assert.ok(logged.includes("TypeError"));
      assert.ok(!logged.includes("refresh-code") && !logged.includes(user.userId));
    });

    it("needs no code, and a refused one doesn't stop the proof", async () => {
      exchangeNativeCode = async () => {
        throw new TypeError("refused");
      };
      for (const authorizationCode of [undefined, "refused"]) {
        const user = await ctx.createUser({ provider: "apple" });
        const { deletionPass } = (await prove({ user, authorizationCode })).json<{ deletionPass: string }>();
        assert.deepEqual((await remove({ user, deletionPass })).json(), {
          status: "deleted",
          appleAccess: "not_removed",
        });
      }
    });

    it("refuses another Apple account, an invalid token and an account of another kind", async () => {
      const user = await ctx.createUser({ provider: "apple" });
      const other = await prove({ user, idToken: "another-person" });
      assert.equal(other.statusCode, 409);
      assert.deepEqual(other.json(), { error: "different_account" });

      const invalid = await prove({ user, idToken: "bad" });
      assert.equal(invalid.statusCode, 403);
      assert.deepEqual(invalid.json(), { error: "proof_rejected" });

      assert.equal((await prove({ user: await ctx.createUser() })).statusCode, 409);
    });
  });

  describe("with email and password", () => {
    async function createEmailUser(): Promise<TestUser> {
      const user = await ctx.createUser();
      const userId = new ObjectId(user.userId);
      await collection(AuthDbCollection.OAuthAccounts).deleteOne({ userId });
      await collection(AuthDbCollection.PasswordAccounts).insertOne({
        userId,
        email: "made-up@example.com",
        passwordHash: await argon2.hash("right"),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      return user;
    }
    const prove = (args: { user: TestUser; password: string }) =>
      post({ user: args.user, path: "/password", payload: { password: args.password } });

    it("deletes with the right password, at most 5 tries a minute", async () => {
      const user = await createEmailUser();
      const wrong = await prove({ user, password: "wrong" });
      assert.equal(wrong.statusCode, 403);
      assert.deepEqual(wrong.json(), { error: "proof_rejected" });

      const right = await prove({ user, password: "right" });
      assert.equal(right.statusCode, 200);
      for (let attempt = 3; attempt <= 5; attempt += 1) {
        assert.equal((await prove({ user, password: "wrong" })).statusCode, 403);
      }
      assert.equal((await prove({ user, password: "right" })).statusCode, 429);

      const { deletionPass } = right.json<{ deletionPass: string }>();
      assert.deepEqual((await remove({ user, deletionPass })).json(), {
        status: "deleted",
        appleAccess: "not_applicable",
      });
      assert.ok(!(await exists(user)));
    });

    it("has no browser proof", async () => {
      const response = await post({
        user: await createEmailUser(),
        path: "/browser",
        headers: { "x-sesori-session-token": randomBytes(32).toString("hex") },
        payload: { clientType: OAuthClientType.AppIOS },
      });
      assert.equal(response.statusCode, 409);
      assert.deepEqual(response.json(), { error: "browser_proof_unavailable" });
    });

    it("refuses a password for an account without one", async () => {
      assert.equal((await prove({ user: await ctx.createUser(), password: "right" })).statusCode, 403);
    });
  });

  it("needs a signed-in account for every route", async () => {
    for (const [method, path] of [
      ["POST", ""],
      ["POST", "/browser"],
      ["GET", "/browser/status"],
      ["POST", "/apple"],
      ["POST", "/password"],
    ] as const) {
      const response = await ctx.app.inject({ method, url: `/auth/account-deletion${path}` });
      assert.equal(response.statusCode, 401, path);
    }
  });

  it("tells the apps that it exists", async () => {
    const user = await ctx.createUser();
    const response = await ctx.app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    assert.equal(response.json<{ accountDeletion: boolean }>().accountDeletion, true);
  });

  it("wakes a waiting app at shutdown", async () => {
    const proof = await startInBrowser({ user: await ctx.createUser() });
    const waiting = proof.status();
    ctx.accountDeletionProofService.releaseWaiters();
    const response = await waiting;
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), { status: "error", message: "service_restarting" });
  });
});

describe("AppleClient revocation", () => {
  afterEach(() => mock.restoreAll());

  it("asks Apple with the client the token belongs to, and throws without its body on a refusal", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const { privateKey } = generateKeyPairSync("ec", {
      namedCurve: "P-256",
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const client = new AppleClient({ teamId: "team", keyId: "key", privateKey });
    const sent: { url: string; body: URLSearchParams }[] = [];
    let answer = () => new Response(JSON.stringify({ refresh_token: "made-up", id_token: "x" }));
    mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      sent.push({ url, body: new URLSearchParams(String(init.body)) });
      return answer();
    });

    assert.equal(await client.exchangeNativeCode({ code: "code", clientId: "app.id" }), "made-up");
    answer = () => new Response(null);
    await client.revoke({ refreshToken: "made-up", clientId: "app.id" });

    assert.deepEqual(
      sent.map(({ url }) => url),
      ["https://appleid.apple.com/auth/token", "https://appleid.apple.com/auth/revoke"],
    );
    assert.equal(sent[0]?.body.get("grant_type"), "authorization_code");
    assert.equal(sent[1]?.body.get("token"), "made-up");
    assert.equal(sent[1]?.body.get("token_type_hint"), "refresh_token");
    assert.ok(sent.every(({ body }) => body.get("client_id") === "app.id" && body.get("client_secret")));

    answer = () => new Response("made-up detail", { status: 400 });
    await assert.rejects(client.revoke({ refreshToken: "made-up", clientId: "app.id" }), (error: Error) => {
      assert.ok(!JSON.stringify(error).includes("made-up"));
      return true;
    });
  });
});

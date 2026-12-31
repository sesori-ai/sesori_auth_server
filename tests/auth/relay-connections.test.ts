import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { ACCESS_TOKEN_TTL_SECONDS } from "../../src/services/token-service.js";
import { FakeRelay } from "../helpers/fake-relay.js";
import { createTestApp, type TestContext, type TestUser } from "../helpers/setup.js";

describe("closing relay connections when sign-ins end", () => {
  const relay = new FakeRelay();
  let ctx: TestContext;

  before(async () => {
    ctx = await createTestApp({ relay });
  });

  beforeEach(() => {
    relay.accountCalls.length = 0;
    relay.bridgeCalls.length = 0;
    relay.errors.length = 0;
  });

  after(async () => {
    await ctx.cleanup();
  });

  async function registerBridge(user: TestUser): Promise<string> {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/auth/bridges",
      headers: { authorization: `Bearer ${user.accessToken}` },
      payload: { name: "Studio Mac", platform: "macos" },
    });
    return res.json<{ id: string }>().id;
  }

  for (const url of ["/auth/logout", "/auth/revoke"] as const) {
    it(`POST ${url} closes the account's connections once`, async () => {
      const user = await ctx.createUser();
      await registerBridge(user);
      const beforeSeconds = Math.floor(Date.now() / 1000);

      const res = await ctx.app.inject({
        method: "POST",
        url,
        headers: { authorization: `Bearer ${user.accessToken}` },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(relay.accountCalls.length, 1);
      assert.deepEqual(relay.bridgeCalls, []);
      const [call] = relay.accountCalls;
      assert.equal(call?.userId, user.userId);
      assert.ok(call.tokensIssuedUpTo >= beforeSeconds);
      assert.equal(call.tokensExpireAt, call.tokensIssuedUpTo + ACCESS_TOKEN_TTL_SECONDS);
    });
  }

  it("DELETE /auth/bridges/:bridgeId closes only the removed computer's connection", async () => {
    const user = await ctx.createUser();
    await registerBridge(user);
    const bridgeId = await registerBridge(user);
    const remove = () =>
      ctx.app.inject({
        method: "DELETE",
        url: `/auth/bridges/${bridgeId}`,
        headers: { authorization: `Bearer ${user.accessToken}` },
      });

    assert.equal((await remove()).statusCode, 200);
    assert.equal((await remove()).statusCode, 404);

    assert.deepEqual(relay.bridgeCalls, [{ userId: user.userId, bridgeId }]);
    assert.deepEqual(relay.accountCalls, []);
  });

  it("signs out even when the relay fails", async () => {
    relay.errors.push(new Error("down"), new Error("down"), new Error("down"));
    const user = await ctx.createUser();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    const refresh = await ctx.app.inject({
      method: "POST",
      url: "/auth/refresh",
      payload: { refreshToken: user.refreshToken },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(refresh.statusCode, 401);
  });

  it("refreshing and removing one device's key or push token close nothing", async () => {
    const user = await ctx.createUser();
    const headers = { authorization: `Bearer ${user.accessToken}` };

    await ctx.app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken: user.refreshToken } });
    await ctx.app.inject({ method: "DELETE", url: "/notifications/tokens/some-token", headers });
    await ctx.app.inject({
      method: "POST",
      url: "/auth/device-keys/delete",
      payload: { refreshToken: user.refreshToken, publicKey: Buffer.alloc(32, 1).toString("base64") },
    });

    // By account, because the failing call of the test above may still be retrying.
    const calls = [...relay.accountCalls, ...relay.bridgeCalls].filter((call) => call.userId === user.userId);
    assert.deepEqual(calls, []);
  });
});

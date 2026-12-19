import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { ObjectId } from "mongodb";
import type { OAuthAccount, PasswordAccount, User } from "../../src/models/documents.js";
import {
  DESKTOP_DOWNLOAD_URL,
  MAC_LINUX_INSTALL_COMMAND,
  WINDOWS_INSTALL_COMMAND,
} from "../../src/services/desktop-link-email-content.js";
import { DESKTOP_LINK_EMAIL_DAILY_CAP } from "../../src/services/desktop-link-email-service.js";
import { ProductAnalyticsPreference } from "../../src/types/product-analytics.js";
import { AuthDbCollection, MongoDbDatabase } from "../../src/types/mongo.js";
import { FakeEmailSender } from "../helpers/fake-email-sender.js";
import { createTestApp, type TestContext } from "../helpers/setup.js";

describe("POST /desktop-link/email", () => {
  let ctx: TestContext;
  const sender = new FakeEmailSender();

  before(async () => {
    ctx = await createTestApp({ emailSender: sender });
  });

  after(async () => {
    await ctx.cleanup();
  });

  beforeEach(() => {
    sender.sent.length = 0;
    sender.failWith = null;
  });

  function postEmailLink(accessToken: string | null) {
    return ctx.app.inject({
      method: "POST",
      url: "/desktop-link/email",
      headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {},
    });
  }

  it("sends one email to the account's own address and returns it", async () => {
    const user = await ctx.createUser({ provider: "google", email: "ada@example.com" });

    const res = await postEmailLink(user.accessToken);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { email: "ada@example.com" });
    assert.equal(sender.sent.length, 1);
    const [sent] = sender.sent;
    assert.equal(sent?.to, "ada@example.com");
    for (const body of [sent?.text, sent?.html]) {
      assert.ok(body?.includes(DESKTOP_DOWNLOAD_URL));
      assert.ok(body?.includes(MAC_LINUX_INSTALL_COMMAND));
      assert.ok(body?.includes(WINDOWS_INSTALL_COMMAND));
      assert.ok(body?.includes("Sign in with Google as you did on your phone."));
    }
  });

  it("ignores any address in the request body", async () => {
    const user = await ctx.createUser({ provider: "github", email: "owner@example.com" });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/desktop-link/email",
      headers: { authorization: `Bearer ${user.accessToken}`, "content-type": "application/json" },
      payload: JSON.stringify({ email: "someone-else@example.com" }),
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { email: "owner@example.com" });
    assert.deepEqual(
      sender.sent.map((sent) => sent.to),
      ["owner@example.com"],
    );
  });

  it("names the email sign-in method for a password account", async () => {
    const userId = new ObjectId();
    const now = new Date();
    await ctx.dbAccessor.getCollection<User>(MongoDbDatabase.Auth, AuthDbCollection.Users).insertOne({
      _id: userId,
      tokenVersion: 0,
      createdAt: now,
      updatedAt: now,
      productAnalyticsPreference: ProductAnalyticsPreference.Enabled,
      productAnalyticsPreferenceUpdatedAt: now,
      productAnalyticsPreferenceRevision: 1,
      productAnalyticsPreferenceLastOperationId: null,
    });
    await ctx.dbAccessor
      .getCollection<PasswordAccount>(MongoDbDatabase.Auth, AuthDbCollection.PasswordAccounts)
      .insertOne({
        _id: new ObjectId(),
        userId,
        email: "pw@example.com",
        passwordHash: "unused",
        createdAt: now,
        updatedAt: now,
      });
    const accessToken = ctx.tokenService.signAccessToken({
      userId: userId.toHexString(),
      provider: "email",
      providerUserId: userId.toHexString(),
    });

    const res = await postEmailLink(accessToken);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { email: "pw@example.com" });
    assert.ok(sender.sent[0]?.text.includes("Sign in with your email and password as you did on your phone."));
  });

  // Released Apple sign-ins stored the email claim only in providerUsername,
  // and later Apple tokens omit it, so the stored shape never repairs itself.
  async function storeUsernameOnly(args: { userId: string; providerUsername: string }) {
    await ctx.dbAccessor
      .getCollection<OAuthAccount>(MongoDbDatabase.Auth, AuthDbCollection.OAuthAccounts)
      .updateOne(
        { userId: new ObjectId(args.userId) },
        { $set: { providerUsername: args.providerUsername }, $unset: { email: "" } },
      );
  }

  it("resolves a legacy Apple account's address from providerUsername on the route and /auth/me", async () => {
    const user = await ctx.createUser({ provider: "apple" });
    await storeUsernameOnly({ userId: user.userId, providerUsername: "Legacy@Example.test" });

    const res = await postEmailLink(user.accessToken);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { email: "legacy@example.test" });
    assert.equal(sender.sent[0]?.to, "legacy@example.test");
    assert.ok(sender.sent[0]?.text.includes("Sign in with Apple as you did on your phone."));

    const me = await ctx.app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().user.email, "legacy@example.test");
  });

  it("never treats another provider's address-like username as its email", async () => {
    const user = await ctx.createUser({ provider: "github" });
    await storeUsernameOnly({ userId: user.userId, providerUsername: "looks@like.an.address" });

    const res = await postEmailLink(user.accessToken);

    assert.equal(res.statusCode, 409);
    assert.equal(sender.sent.length, 0);
  });

  it("refuses with 409 when the account has no email, without using the daily cap", async () => {
    const user = await ctx.createUser({ provider: "github", email: null });

    for (let attempt = 0; attempt <= DESKTOP_LINK_EMAIL_DAILY_CAP; attempt += 1) {
      const res = await postEmailLink(user.accessToken);
      assert.equal(res.statusCode, 409);
      assert.deepEqual(res.json(), { error: "account_email_missing" });
    }

    assert.equal(sender.sent.length, 0);
  });

  it("caps sends per account per day with 429", async () => {
    const user = await ctx.createUser({ provider: "google", email: "capped@example.com" });
    const other = await ctx.createUser({ provider: "google", email: "other@example.com" });

    for (let attempt = 0; attempt < DESKTOP_LINK_EMAIL_DAILY_CAP; attempt += 1) {
      const res = await postEmailLink(user.accessToken);
      assert.equal(res.statusCode, 200);
    }

    const capped = await postEmailLink(user.accessToken);
    assert.equal(capped.statusCode, 429);
    assert.deepEqual(capped.json(), { error: "quota_exceeded", service: "desktop_link_email" });
    assert.equal(sender.sent.length, DESKTOP_LINK_EMAIL_DAILY_CAP);

    const otherRes = await postEmailLink(other.accessToken);
    assert.equal(otherRes.statusCode, 200);
  });

  it("answers 502 when the provider fails", async () => {
    const user = await ctx.createUser({ provider: "google", email: "fail@example.com" });
    sender.failWith = new Error("RESEND_SEND_FAILED status=500");

    const res = await postEmailLink(user.accessToken);

    assert.equal(res.statusCode, 502);
    assert.deepEqual(res.json(), { error: "bad_gateway" });
  });

  it("requires authentication", async () => {
    const res = await postEmailLink(null);

    assert.equal(res.statusCode, 401);
    assert.equal(sender.sent.length, 0);
  });
});

describe("account email on the user object", () => {
  let ctx: TestContext;

  before(async () => {
    ctx = await createTestApp();
  });

  after(async () => {
    await ctx.cleanup();
  });

  it("returns the email on /auth/me, and null when the account has none", async () => {
    const withEmail = await ctx.createUser({ provider: "google", email: "me@example.com" });
    const withoutEmail = await ctx.createUser({ provider: "github" });

    for (const [user, expected] of [
      [withEmail, "me@example.com"],
      [withoutEmail, null],
    ] as const) {
      const res = await ctx.app.inject({
        method: "GET",
        url: "/auth/me",
        headers: { authorization: `Bearer ${user.accessToken}` },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().user.email, expected);
    }
  });

  it("returns the email on a token refresh", async () => {
    const user = await ctx.createUser({ provider: "google", email: "refresh@example.com" });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/auth/refresh",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ refreshToken: user.refreshToken }),
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.json().user.email, "refresh@example.com");
  });
});

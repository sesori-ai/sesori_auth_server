import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { ObjectId } from "mongodb";
import { createTestApp, type TestContext, type TestUser } from "../helpers/setup.js";
import type { Bridge, User } from "../../src/models/documents.js";
import { BridgePlatform, BridgeStatus } from "../../src/models/bridge.js";
import { AuthDbCollection, MongoDbDatabase } from "../../src/types/mongo.js";

type BridgeSummaryBody = {
  id: string;
  identityKey: string | null;
  legacyHandshakeAllowed: boolean;
};

type DeviceKeysBody = {
  deviceKeys: { publicKey: string; createdAt: string }[];
  legacyClientsRefused: boolean;
};

const HOST_KEY = "0123456789abcdef".repeat(4);

function newPublicKey(): string {
  return crypto.randomBytes(32).toString("base64");
}

describe("key directory routes", () => {
  let ctx: TestContext;

  before(async () => {
    ctx = await createTestApp();
  });

  after(async () => {
    await ctx.cleanup();
  });

  function bridges() {
    return ctx.dbAccessor.getCollection<Bridge>(MongoDbDatabase.Auth, AuthDbCollection.Bridges);
  }

  function users() {
    return ctx.dbAccessor.getCollection<User>(MongoDbDatabase.Auth, AuthDbCollection.Users);
  }

  async function registerBridge(args: { user: TestUser; bridgeId?: string; hostKey?: string }) {
    const response = await ctx.app.inject({
      method: "POST",
      url: "/auth/bridges",
      headers: { authorization: `Bearer ${args.user.accessToken}` },
      payload: { name: "laptop", platform: "macos", bridgeId: args.bridgeId, hostKey: args.hostKey },
    });
    assert.ok(response.statusCode === 200 || response.statusCode === 201, response.body);
    return response.json<BridgeSummaryBody>();
  }

  // A record exactly as the server wrote it before the key directory shipped.
  async function insertLegacyBridge(args: { user: TestUser }): Promise<string> {
    const now = new Date();
    const bridgeId = `br_${crypto.randomBytes(12).toString("base64url")}`;
    await bridges().insertOne({
      _id: new ObjectId(),
      bridgeId,
      userId: new ObjectId(args.user.userId),
      name: "old laptop",
      platform: BridgePlatform.macos,
      status: BridgeStatus.inactive,
      hostKey: HOST_KEY,
      addedAt: now,
      lastSeenAt: null,
      lastSeenIp: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    return bridgeId;
  }

  function putIdentityKey(args: { bridgeId: string; payload: object; accessToken?: string }) {
    return ctx.app.inject({
      method: "PUT",
      url: `/auth/bridges/${args.bridgeId}/identity-key`,
      headers: args.accessToken ? { authorization: `Bearer ${args.accessToken}` } : {},
      payload: args.payload,
    });
  }

  async function findSummary(args: { user: TestUser; bridgeId: string }): Promise<BridgeSummaryBody | undefined> {
    const response = await ctx.app.inject({
      method: "GET",
      url: "/auth/bridges",
      headers: { authorization: `Bearer ${args.user.accessToken}` },
    });
    assert.equal(response.statusCode, 200);
    return response.json<{ bridges: BridgeSummaryBody[] }>().bridges.find((bridge) => bridge.id === args.bridgeId);
  }

  function listDeviceKeys(args: { user: TestUser }) {
    return ctx.app.inject({
      method: "GET",
      url: "/auth/device-keys",
      headers: { authorization: `Bearer ${args.user.accessToken}` },
    });
  }

  function postDeviceKey(args: { path: string; payload: object; accessToken?: string }) {
    return ctx.app.inject({
      method: "POST",
      url: args.path,
      headers: args.accessToken ? { authorization: `Bearer ${args.accessToken}` } : {},
      payload: args.payload,
    });
  }

  describe("PUT /auth/bridges/:bridgeId/identity-key", () => {
    it("sets the key with the refresh token and reports it in summaries", async () => {
      const user = await ctx.createUser();
      const bridge = await registerBridge({ user });
      const identityKey = newPublicKey();

      const response = await putIdentityKey({
        bridgeId: bridge.id,
        payload: { refreshToken: user.refreshToken, identityKey },
      });

      assert.equal(response.statusCode, 200);
      const summary = response.json<BridgeSummaryBody>();
      assert.equal(summary.identityKey, identityKey);
      assert.equal(summary.legacyHandshakeAllowed, false);

      const me = await ctx.app.inject({
        method: "GET",
        url: "/auth/me",
        headers: { authorization: `Bearer ${user.accessToken}` },
      });
      const listed = me.json<{ bridges: BridgeSummaryBody[] }>().bridges.find((entry) => entry.id === bridge.id);
      assert.equal(listed?.identityKey, identityKey);
    });

    it("replaces an existing key", async () => {
      const user = await ctx.createUser();
      const bridge = await registerBridge({ user });
      await putIdentityKey({
        bridgeId: bridge.id,
        payload: { refreshToken: user.refreshToken, identityKey: newPublicKey() },
      });
      const replacement = newPublicKey();

      const response = await putIdentityKey({
        bridgeId: bridge.id,
        payload: { refreshToken: user.refreshToken, identityKey: replacement },
      });

      assert.equal(response.statusCode, 200);
      assert.equal(response.json<BridgeSummaryBody>().identityKey, replacement);
    });

    it("rejects an access token alone with 401", async () => {
      const user = await ctx.createUser();
      const bridge = await registerBridge({ user });

      const headerOnly = await putIdentityKey({
        bridgeId: bridge.id,
        accessToken: user.accessToken,
        payload: { identityKey: newPublicKey() },
      });
      const accessTokenInBody = await putIdentityKey({
        bridgeId: bridge.id,
        accessToken: user.accessToken,
        payload: { refreshToken: user.accessToken, identityKey: newPublicKey() },
      });

      assert.equal(headerOnly.statusCode, 401);
      assert.equal(accessTokenInBody.statusCode, 401);
      assert.equal((await findSummary({ user, bridgeId: bridge.id }))?.identityKey, null);
    });

    it("rejects malformed, expired and revoked refresh tokens with 401", async () => {
      const user = await ctx.createUser();
      const bridge = await registerBridge({ user });
      const identityKey = newPublicKey();

      const malformed = await putIdentityKey({
        bridgeId: bridge.id,
        payload: { refreshToken: "not-a-jwt", identityKey },
      });
      const expired = await putIdentityKey({
        bridgeId: bridge.id,
        payload: { refreshToken: ctx.createExpiredRefreshToken(user.userId), identityKey },
      });
      await users().updateOne({ _id: new ObjectId(user.userId) }, { $inc: { tokenVersion: 1 } });
      const revoked = await putIdentityKey({
        bridgeId: bridge.id,
        payload: { refreshToken: user.refreshToken, identityKey },
      });

      assert.equal(malformed.statusCode, 401);
      assert.equal(expired.statusCode, 401);
      assert.equal(revoked.statusCode, 401);
      const stored = await bridges().findOne({ bridgeId: bridge.id });
      assert.equal(stored?.identityKey, undefined);
    });

    it("rejects a key that is not a canonical base64 32-byte key with 400", async () => {
      const user = await ctx.createUser();
      const bridge = await registerBridge({ user });
      const key = crypto.randomBytes(32);

      for (const identityKey of [
        key.toString("base64url"),
        key.toString("hex"),
        crypto.randomBytes(31).toString("base64"),
        crypto.randomBytes(33).toString("base64"),
      ]) {
        const response = await putIdentityKey({
          bridgeId: bridge.id,
          payload: { refreshToken: user.refreshToken, identityKey },
        });
        assert.equal(response.statusCode, 400, identityKey);
      }
    });

    it("answers 404 for another user's bridge and for a revoked bridge", async () => {
      const owner = await ctx.createUser();
      const other = await ctx.createUser();
      const bridge = await registerBridge({ user: owner });

      const foreign = await putIdentityKey({
        bridgeId: bridge.id,
        payload: { refreshToken: other.refreshToken, identityKey: newPublicKey() },
      });
      const deleted = await ctx.app.inject({
        method: "DELETE",
        url: `/auth/bridges/${bridge.id}`,
        headers: { authorization: `Bearer ${owner.accessToken}` },
      });
      assert.equal(deleted.statusCode, 200);
      const revoked = await putIdentityKey({
        bridgeId: bridge.id,
        payload: { refreshToken: owner.refreshToken, identityKey: newPublicKey() },
      });

      assert.equal(foreign.statusCode, 404);
      assert.equal(revoked.statusCode, 404);
      const stored = await bridges().findOne({ bridgeId: bridge.id });
      assert.equal(stored?.identityKey, undefined);
    });
  });

  describe("legacyHandshakeAllowed", () => {
    it("is true only for a keyless record from before the key directory", async () => {
      const user = await ctx.createUser();
      const legacyId = await insertLegacyBridge({ user });
      const fresh = await registerBridge({ user });

      assert.equal((await findSummary({ user, bridgeId: legacyId }))?.legacyHandshakeAllowed, true);
      assert.equal(fresh.legacyHandshakeAllowed, false);
      assert.equal(fresh.identityKey, null);
    });

    it("turns false once a key is set and stays false on re-registration", async () => {
      const user = await ctx.createUser();
      const legacyId = await insertLegacyBridge({ user });
      const identityKey = newPublicKey();

      const set = await putIdentityKey({
        bridgeId: legacyId,
        payload: { refreshToken: user.refreshToken, identityKey },
      });
      assert.equal(set.json<BridgeSummaryBody>().legacyHandshakeAllowed, false);

      const byId = await registerBridge({ user, bridgeId: legacyId, hostKey: HOST_KEY });
      const byHostKey = await registerBridge({ user, hostKey: HOST_KEY });

      for (const summary of [byId, byHostKey]) {
        assert.equal(summary.id, legacyId);
        assert.equal(summary.identityKey, identityKey);
        assert.equal(summary.legacyHandshakeAllowed, false);
      }
    });

    it("never marks an old keyless record as new on re-registration", async () => {
      const user = await ctx.createUser();
      const legacyId = await insertLegacyBridge({ user });

      const summary = await registerBridge({ user, bridgeId: legacyId });

      assert.equal(summary.id, legacyId);
      assert.equal(summary.legacyHandshakeAllowed, true);
    });

    it("is false for a record created after the old one was revoked", async () => {
      const user = await ctx.createUser();
      const legacyId = await insertLegacyBridge({ user });
      const deleted = await ctx.app.inject({
        method: "DELETE",
        url: `/auth/bridges/${legacyId}`,
        headers: { authorization: `Bearer ${user.accessToken}` },
      });
      assert.equal(deleted.statusCode, 200);

      const recreated = await registerBridge({ user, bridgeId: legacyId, hostKey: HOST_KEY });

      assert.notEqual(recreated.id, legacyId);
      assert.equal(recreated.legacyHandshakeAllowed, false);
    });
  });

  describe("device keys", () => {
    it("enrolls idempotently and lists with the access token", async () => {
      const user = await ctx.createUser();
      const publicKey = newPublicKey();

      const first = await postDeviceKey({
        path: "/auth/device-keys",
        payload: { refreshToken: user.refreshToken, publicKey },
      });
      const second = await postDeviceKey({
        path: "/auth/device-keys",
        payload: { refreshToken: user.refreshToken, publicKey },
      });

      assert.equal(first.statusCode, 200);
      assert.equal(second.statusCode, 200);
      assert.deepEqual(second.json(), first.json());
      const listed = await listDeviceKeys({ user });
      assert.equal(listed.statusCode, 200);
      assert.deepEqual(listed.json<DeviceKeysBody>(), {
        deviceKeys: [first.json()],
        legacyClientsRefused: false,
      });
    });

    it("deletes only the caller's key", async () => {
      const user = await ctx.createUser();
      const other = await ctx.createUser();
      const publicKey = newPublicKey();
      const kept = newPublicKey();
      for (const [owner, key] of [
        [user, publicKey],
        [user, kept],
        [other, publicKey],
      ] as const) {
        const enrolled = await postDeviceKey({
          path: "/auth/device-keys",
          payload: { refreshToken: owner.refreshToken, publicKey: key },
        });
        assert.equal(enrolled.statusCode, 200);
      }

      const deleted = await postDeviceKey({
        path: "/auth/device-keys/delete",
        payload: { refreshToken: user.refreshToken, publicKey },
      });
      const again = await postDeviceKey({
        path: "/auth/device-keys/delete",
        payload: { refreshToken: user.refreshToken, publicKey },
      });

      assert.equal(deleted.statusCode, 200);
      assert.equal(again.statusCode, 200);
      const mine = (await listDeviceKeys({ user })).json<DeviceKeysBody>();
      const theirs = (await listDeviceKeys({ user: other })).json<DeviceKeysBody>();
      assert.deepEqual(
        mine.deviceKeys.map((entry) => entry.publicKey),
        [kept],
      );
      assert.deepEqual(
        theirs.deviceKeys.map((entry) => entry.publicKey),
        [publicKey],
      );
    });

    it("rejects writes without a valid refresh token with 401", async () => {
      const user = await ctx.createUser();
      const publicKey = newPublicKey();

      for (const path of ["/auth/device-keys", "/auth/device-keys/delete"]) {
        const headerOnly = await postDeviceKey({ path, accessToken: user.accessToken, payload: { publicKey } });
        const accessTokenInBody = await postDeviceKey({
          path,
          payload: { refreshToken: user.accessToken, publicKey },
        });
        const expired = await postDeviceKey({
          path,
          payload: { refreshToken: ctx.createExpiredRefreshToken(user.userId), publicKey },
        });
        assert.equal(headerOnly.statusCode, 401, path);
        assert.equal(accessTokenInBody.statusCode, 401, path);
        assert.equal(expired.statusCode, 401, path);
      }

      await users().updateOne({ _id: new ObjectId(user.userId) }, { $inc: { tokenVersion: 1 } });
      const revoked = await postDeviceKey({
        path: "/auth/device-keys",
        payload: { refreshToken: user.refreshToken, publicKey },
      });
      assert.equal(revoked.statusCode, 401);
      assert.deepEqual((await listDeviceKeys({ user })).json<DeviceKeysBody>().deviceKeys, []);
    });

    it("rejects a malformed key with 400", async () => {
      const user = await ctx.createUser();

      const response = await postDeviceKey({
        path: "/auth/device-keys",
        payload: { refreshToken: user.refreshToken, publicKey: crypto.randomBytes(32).toString("base64url") },
      });

      assert.equal(response.statusCode, 400);
    });

    it("requires the access token to list", async () => {
      const response = await ctx.app.inject({ method: "GET", url: "/auth/device-keys" });

      assert.equal(response.statusCode, 401);
    });

    it("follows users.legacyClientsRefused when it is a boolean", async () => {
      const user = await ctx.createUser();
      const userFilter = { _id: new ObjectId(user.userId) };

      assert.equal((await listDeviceKeys({ user })).json<DeviceKeysBody>().legacyClientsRefused, false);

      await users().updateOne(userFilter, { $set: { legacyClientsRefused: true } });
      assert.equal((await listDeviceKeys({ user })).json<DeviceKeysBody>().legacyClientsRefused, true);

      await users().updateOne(userFilter, { $set: { legacyClientsRefused: false } });
      assert.equal((await listDeviceKeys({ user })).json<DeviceKeysBody>().legacyClientsRefused, false);
    });
  });
});

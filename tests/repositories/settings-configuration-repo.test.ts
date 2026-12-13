import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { InboxThreshold } from "../../src/models/settings.js";
import { SettingsConfigurationRepository } from "../../src/repositories/settings-configuration-repo.js";
import { AuthDbCollection, MongoDbDatabase } from "../../src/types/mongo.js";
import { createTestApp, type TestContext } from "../helpers/setup.js";

describe("SettingsConfigurationRepository", () => {
  let ctx: TestContext;

  before(async () => {
    ctx = await createTestApp();
  });

  after(async () => {
    await ctx.cleanup();
  });

  it("configures a unique compound index for each user and device", async () => {
    const collection = ctx.dbAccessor.getCollection(MongoDbDatabase.Auth, AuthDbCollection.SettingsConfiguration);

    const indexes = await collection.indexes();
    const compoundIndex = indexes.find(
      (index) => index.key.userId === 1 && index.key.deviceId === 1 && Object.keys(index.key).length === 2,
    );

    assert.ok(compoundIndex);
    assert.equal(compoundIndex.unique, true);
  });

  it("findByUserId returns only the calling user's devices", async () => {
    const owner = await ctx.createUser();
    const other = await ctx.createUser();
    const repo = new SettingsConfigurationRepository(ctx.dbAccessor);
    const firstDevice = randomUUID();
    const secondDevice = randomUUID();

    await repo.upsert(owner.userId, firstDevice, { notifications: { aiInteraction: false } });
    await repo.upsert(owner.userId, secondDevice, { notifications: { systemUpdate: false } });
    await repo.upsert(other.userId, randomUUID(), { notifications: { aiInteraction: false } });

    const documents = await repo.findByUserId(owner.userId);

    assert.deepEqual(documents.map((document) => document.deviceId).sort(), [firstDevice, secondDevice].sort());
    assert.ok(documents.every((document) => document.userId.toHexString() === owner.userId));
  });

  it("findByUserId returns an empty list for an invalid or unknown user", async () => {
    const repo = new SettingsConfigurationRepository(ctx.dbAccessor);

    assert.deepEqual(await repo.findByUserId("not-an-object-id"), []);
    assert.deepEqual(await repo.findByUserId("69b2aeaa1755fd6c00000000"), []);
  });

  it("upsert creates a sparse document scoped to the user and device", async () => {
    const user = await ctx.createUser();
    const repo = new SettingsConfigurationRepository(ctx.dbAccessor);
    const deviceId = randomUUID();

    const doc = await repo.upsert(user.userId, deviceId, { notifications: { aiInteraction: false } });

    assert.equal(doc.userId.toHexString(), user.userId);
    assert.equal(doc.deviceId, deviceId);
    assert.deepEqual(doc.notifications, { aiInteraction: false });
    assert.ok(doc.createdAt instanceof Date);
  });

  it("upsert merges a second toggle without dropping the first", async () => {
    const user = await ctx.createUser();
    const repo = new SettingsConfigurationRepository(ctx.dbAccessor);
    const deviceId = randomUUID();

    await repo.upsert(user.userId, deviceId, { notifications: { aiInteraction: false } });
    const merged = await repo.upsert(user.userId, deviceId, { notifications: { inboxThreshold: InboxThreshold.Off } });

    assert.deepEqual(merged.notifications, { aiInteraction: false, inboxThreshold: InboxThreshold.Off });
  });

  it("deleteAllForUser removes every device the account registered", async () => {
    const owner = await ctx.createUser();
    const other = await ctx.createUser();
    const repo = new SettingsConfigurationRepository(ctx.dbAccessor);
    const sharedDeviceId = randomUUID();

    await repo.upsert(owner.userId, randomUUID(), { notifications: { aiInteraction: false } });
    await repo.upsert(owner.userId, randomUUID(), { notifications: { systemUpdate: false } });
    await repo.upsert(owner.userId, sharedDeviceId, { notifications: { systemUpdate: false } });
    await repo.upsert(other.userId, sharedDeviceId, { notifications: { aiInteraction: false } });

    await repo.deleteAllForUser(owner.userId);

    assert.deepEqual(await repo.findByUserId(owner.userId), []);

    // The shared deviceId proves the delete is scoped by account rather than by
    // device: another user's record for the same id must survive.
    const survivors = await repo.findByUserId(other.userId);
    assert.equal(survivors.length, 1);
    assert.equal(survivors[0]?.deviceId, sharedDeviceId);
  });

  // A malformed id means the caller is broken. Returning quietly would report a
  // purge that never happened on the account-deletion path this method exists to
  // serve, so it fails loudly like upsert does.
  it("deleteAllForUser rejects a malformed user id rather than reporting a silent success", async () => {
    const repo = new SettingsConfigurationRepository(ctx.dbAccessor);

    await assert.rejects(() => repo.deleteAllForUser("not-an-object-id"));
  });

  it("deleteAllForUser is a no-op for a well-formed but unknown user", async () => {
    const user = await ctx.createUser();
    const repo = new SettingsConfigurationRepository(ctx.dbAccessor);
    await repo.upsert(user.userId, randomUUID(), { notifications: { aiInteraction: false } });

    await repo.deleteAllForUser("69b2aeaa1755fd6c00000000");

    assert.equal((await repo.findByUserId(user.userId)).length, 1);
  });
});

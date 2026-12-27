import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { indexKeyMatches, indexMatchesDesired, type IndexDefinition } from "../../src/db/mongo-db-accessor.js";
import { createTestApp } from "../helpers/setup.js";
import { MongoDbDatabase, AuthDbCollection } from "../../src/types/mongo.js";

describe("indexKeyMatches", () => {
  it("returns true for identical single-field specs", () => {
    assert.equal(indexKeyMatches({ email: 1 }, { email: 1 }), true);
  });

  it("returns true for identical compound specs", () => {
    assert.equal(indexKeyMatches({ userId: 1, word: 1 }, { userId: 1, word: 1 }), true);
  });

  it("returns false when field order differs", () => {
    assert.equal(indexKeyMatches({ a: 1, b: 1 }, { b: 1, a: 1 }), false);
  });

  it("returns false when field names differ", () => {
    assert.equal(indexKeyMatches({ email: 1 }, { userId: 1 }), false);
  });

  it("returns false when key directions differ", () => {
    assert.equal(indexKeyMatches({ email: 1 }, { email: -1 }), false);
  });

  it("returns false when key count differs", () => {
    assert.equal(indexKeyMatches({ email: 1 }, { email: 1, userId: 1 }), false);
  });
});

describe("issue report retention index", () => {
  it("creates a 180 day TTL index on createdAt and recognizes it on a second run", async () => {
    const ctx = await createTestApp();
    try {
      const collection = ctx.dbAccessor.getDb(MongoDbDatabase.Auth).collection(AuthDbCollection.IssueReports);
      const before = await collection.indexes();
      const ttl = before.find((index) => indexKeyMatches(index.key, { createdAt: 1 }));
      assert.equal(ttl?.expireAfterSeconds, 15_552_000);

      await ctx.dbAccessor.ensureIndexes();

      assert.deepEqual(await collection.indexes(), before);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe("indexMatchesDesired", () => {
  it("returns true when key and unique option match", () => {
    const existing = { key: { email: 1 }, unique: true, name: "email_1", v: 2 };
    const desired: IndexDefinition = { spec: { email: 1 }, options: { unique: true } };
    assert.equal(indexMatchesDesired(existing, desired), true);
  });

  it("returns true when key matches and both are non-unique", () => {
    const existing = { key: { userId: 1 }, name: "userId_1", v: 2 };
    const desired: IndexDefinition = { spec: { userId: 1 } };
    assert.equal(indexMatchesDesired(existing, desired), true);
  });

  it("returns false when key differs", () => {
    const existing = { key: { email: 1 }, unique: true, name: "email_1", v: 2 };
    const desired: IndexDefinition = { spec: { userId: 1 }, options: { unique: true } };
    assert.equal(indexMatchesDesired(existing, desired), false);
  });

  it("returns false when unique option differs", () => {
    const existing = { key: { userId: 1 }, name: "userId_1", v: 2 };
    const desired: IndexDefinition = { spec: { userId: 1 }, options: { unique: true } };
    assert.equal(indexMatchesDesired(existing, desired), false);
  });

  it("returns false when existing is unique but desired is not", () => {
    const existing = { key: { userId: 1 }, unique: true, name: "userId_1", v: 2 };
    const desired: IndexDefinition = { spec: { userId: 1 } };
    assert.equal(indexMatchesDesired(existing, desired), false);
  });

  it("compares partialFilterExpression by value", () => {
    const desired: IndexDefinition = {
      spec: { userId: 1, hostKey: 1 },
      options: { partialFilterExpression: { hostKey: { $exists: true } } },
    };
    const existing = {
      key: { userId: 1, hostKey: 1 },
      name: "userId_1_hostKey_1",
      v: 2,
      partialFilterExpression: { hostKey: { $exists: true } },
    };
    assert.equal(indexMatchesDesired(existing, desired), true);
    assert.equal(indexMatchesDesired({ ...existing, partialFilterExpression: { hostKey: 1 } }, desired), false);
    assert.equal(indexMatchesDesired({ ...existing, partialFilterExpression: undefined }, desired), false);
  });
});

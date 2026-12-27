import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestApp, type TestContext } from "../helpers/setup.js";
import { MongoDbDatabase } from "../../src/types/mongo.js";

const projectKey = `prj_v1_${"A".repeat(43)}`;

// The three calls exactly as a 1.16 bridge makes them, with the reply it parses.
const legacyCalls = [
  { method: "GET", url: `/voice/glossary?projectKey=${projectKey}`, payload: undefined, reply: { words: [] } },
  {
    method: "POST",
    url: "/voice/glossary",
    payload: { scope: { type: "repository", projectKey }, words: ["Sesori"] },
    reply: { added: [] },
  },
  {
    method: "DELETE",
    url: "/voice/glossary",
    payload: { scope: { type: "bridge_local", projectKey, bridgeId: "br_bridge0001" }, words: ["Sesori"] },
    reply: { removed: 0 },
  },
] as const;

describe("Retired glossary routes", () => {
  let ctx: TestContext;

  before(async () => {
    ctx = await createTestApp();
  });

  after(async () => {
    await ctx.cleanup();
  });

  for (const { method, url, payload, reply } of legacyCalls) {
    it(`${method} answers empty and stores nothing`, async () => {
      const user = await ctx.createUser();

      const res = await ctx.app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${user.accessToken}` },
        payload,
      });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), reply);
      const collections = await ctx.dbAccessor.getDb(MongoDbDatabase.Auth).listCollections().toArray();
      assert.equal(
        collections.some((collection) => collection.name === "glossaryEntries"),
        false,
      );
    });

    it(`${method} returns 401 without authentication`, async () => {
      assert.equal((await ctx.app.inject({ method, url, payload })).statusCode, 401);
    });
  }

  it("returns 400 for malformed requests", async () => {
    const user = await ctx.createUser();
    const scope = { type: "repository", projectKey };
    const malformed = [
      { method: "GET", url: "/voice/glossary?projectKey=nope", payload: undefined },
      ...(["POST", "DELETE"] as const).flatMap((method) =>
        [
          { words: ["Sesori"] },
          { scope: { ...scope, bridgeId: "br_bridge0001" }, words: ["Sesori"] },
          { scope: { type: "bridge_local", projectKey }, words: ["Sesori"] },
          { scope, words: ["  "] },
          { scope, words: [] },
        ].map((payload) => ({ method, url: "/voice/glossary", payload })),
      ),
    ] as const;

    for (const request of malformed) {
      const res = await ctx.app.inject({ ...request, headers: { authorization: `Bearer ${user.accessToken}` } });
      assert.equal(res.statusCode, 400, JSON.stringify(request));
    }
  });

  it("leaves words stored before the feature was retired untouched", async () => {
    const collection = ctx.dbAccessor.getDb(MongoDbDatabase.Auth).collection("glossaryEntries");
    await collection.insertOne({ words: ["Sesori"] });

    await ctx.dbAccessor.ensureIndexes();

    assert.equal(await collection.countDocuments(), 1);
  });
});

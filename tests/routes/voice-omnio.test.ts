import { describe, it, before, after, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ObjectId } from "mongodb";
import { createTestApp, type TestContext, type TestUser } from "../helpers/setup.js";
import { OpenAIClient } from "../../src/clients/openai-client.js";
import { SonioxInteractionsClient } from "../../src/clients/soniox-interactions-client.js";
import { OmnioInteractionService } from "../../src/services/omnio-interaction-service.js";
import { DAILY_VOICE_SUMMARY_LIMIT } from "../../src/services/voice-summary-service.js";
import { DailyUsageRepository } from "../../src/repositories/daily-usage-repo.js";

const responseFixture: unknown = JSON.parse(
  readFileSync(new URL("../fixtures/soniox-create-interaction-response.json", import.meta.url), "utf8"),
);

function auth(user: TestUser): Record<string, string> {
  return { authorization: `Bearer ${user.accessToken}`, "content-type": "application/json" };
}

describe("voice Omnio routes", () => {
  let ctx: TestContext;
  let allowed: TestUser;
  let denied: TestUser;
  const sonioxBodies: unknown[] = [];

  before(async () => {
    const allowedUserId = new ObjectId().toHexString();
    const client = new SonioxInteractionsClient({
      apiKey: "project-key",
      baseUrl: "https://api.soniox.com",
      fetchFn: async (_input, init) => {
        sonioxBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify(responseFixture), { status: 201 });
      },
    });
    ctx = await createTestApp({
      configOverrides: { OMNIO_ALLOWED_USER_IDS: [allowedUserId] },
      omnioInteractionService: new OmnioInteractionService({ client, voice: "Emma" }),
    });
    allowed = await ctx.createUser({ userId: allowedUserId });
    denied = await ctx.createUser();
  });

  after(async () => {
    await ctx.cleanup();
  });

  afterEach(() => {
    mock.restoreAll();
  });

  describe("GET /voice/omnio/access", () => {
    it("answers allowed for an allowlisted account", async () => {
      const res = await ctx.app.inject({ method: "GET", url: "/voice/omnio/access", headers: auth(allowed) });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { allowed: true });
    });

    it("answers not allowed for any other account", async () => {
      const res = await ctx.app.inject({ method: "GET", url: "/voice/omnio/access", headers: auth(denied) });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { allowed: false });
    });

    it("requires authentication", async () => {
      const res = await ctx.app.inject({ method: "GET", url: "/voice/omnio/access" });

      assert.equal(res.statusCode, 401);
    });
  });

  describe("POST /voice/omnio/interactions", () => {
    it("creates an interaction for an allowlisted account", async () => {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/voice/omnio/interactions",
        headers: auth(allowed),
        payload: JSON.stringify({
          primer: [
            { role: "user", text: "What did we decide?" },
            { role: "assistant", text: "We decided to ship the fix today." },
          ],
        }),
      });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), {
        interactionId: "4f0f7d6e-3a52-4b8e-9c1d-2f3e4a5b6c7d",
        webrtcUrl: "https://interactions-rt.soniox.com/v1/interactions/4f0f7d6e-3a52-4b8e-9c1d-2f3e4a5b6c7d/webrtc",
        iceServers: [
          {
            urls: ["turn:turn.soniox.com:3478?transport=udp", "turns:turn.soniox.com:443?transport=tcp"],
            username: "fixture-user",
            credential: "fixture-credential",
          },
        ],
        tempApiKey: "temp-fixture-key",
        expiresAt: "2026-12-20T12:01:00Z",
      });
      const sent = sonioxBodies.at(-1) as { client_reference_id: string; history: unknown[] };
      assert.equal(sent.client_reference_id, allowed.userId);
      assert.deepEqual(sent.history, [
        { type: "user_input", text: "What did we decide?", typed: true },
        { type: "agent_output", text: "We decided to ship the fix today." },
      ]);
    });

    it("refuses an account that is not allowlisted, without calling Soniox", async () => {
      const before = sonioxBodies.length;
      const res = await ctx.app.inject({
        method: "POST",
        url: "/voice/omnio/interactions",
        headers: auth(denied),
        payload: JSON.stringify({ primer: [] }),
      });

      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json(), { error: "forbidden" });
      assert.equal(sonioxBodies.length, before);
    });

    it("rejects an invalid primer", async () => {
      const invalidBodies = [
        {},
        { primer: [{ role: "system", text: "hi" }] },
        { primer: [{ role: "user", text: "" }] },
        { primer: [{ role: "user", text: "x".repeat(2_001) }] },
        { primer: Array.from({ length: 9 }, () => ({ role: "user", text: "hi" })) },
      ];

      for (const payload of invalidBodies) {
        const res = await ctx.app.inject({
          method: "POST",
          url: "/voice/omnio/interactions",
          headers: auth(allowed),
          payload: JSON.stringify(payload),
        });

        assert.equal(res.statusCode, 400, JSON.stringify(payload));
      }
    });

    it("requires authentication", async () => {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/voice/omnio/interactions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ primer: [] }),
      });

      assert.equal(res.statusCode, 401);
    });
  });

  describe("POST /sessions/voice-summary", () => {
    it("summarizes the transcript for an allowlisted account", async () => {
      mock.method(OpenAIClient.prototype, "chatCompletion", async () => "They fixed the build and shipped it.");

      const res = await ctx.app.inject({
        method: "POST",
        url: "/sessions/voice-summary",
        headers: auth(allowed),
        payload: JSON.stringify({ transcript: "User: fix the build\nSesori: done" }),
      });

      assert.equal(res.statusCode, 200);
      const body = res.json<{ summary: string; generationMs: number }>();
      assert.equal(body.summary, "They fixed the build and shipped it.");
      assert.ok(Number.isInteger(body.generationMs) && body.generationMs >= 0);
    });

    it("refuses an account that is not allowlisted, without calling OpenAI", async () => {
      const completion = mock.method(OpenAIClient.prototype, "chatCompletion", async () => "unused");

      const res = await ctx.app.inject({
        method: "POST",
        url: "/sessions/voice-summary",
        headers: auth(denied),
        payload: JSON.stringify({ transcript: "User: hi" }),
      });

      assert.equal(res.statusCode, 403);
      assert.equal(completion.mock.callCount(), 0);
    });

    it("rejects a missing or empty transcript", async () => {
      for (const payload of [{}, { transcript: "" }, { transcript: 3 }]) {
        const res = await ctx.app.inject({
          method: "POST",
          url: "/sessions/voice-summary",
          headers: auth(allowed),
          payload: JSON.stringify(payload),
        });

        assert.equal(res.statusCode, 400, JSON.stringify(payload));
      }
    });

    it("answers 429 once the daily summary limit is used", async () => {
      const completion = mock.method(OpenAIClient.prototype, "chatCompletion", async () => "unused");
      const repo = new DailyUsageRepository(ctx.dbAccessor);
      for (let i = 0; i < DAILY_VOICE_SUMMARY_LIMIT; i++) {
        await repo.incrementVoiceSummaryRequestCount({ userId: allowed.userId });
      }

      const res = await ctx.app.inject({
        method: "POST",
        url: "/sessions/voice-summary",
        headers: auth(allowed),
        payload: JSON.stringify({ transcript: "User: hi" }),
      });

      assert.equal(res.statusCode, 429);
      assert.equal(res.json<{ service: string }>().service, "voice_summary");
      assert.equal(completion.mock.callCount(), 0);
    });
  });
});

describe("voice Omnio routes without an Omnio client", () => {
  let ctx: TestContext;
  let allowedUserId: string;

  before(async () => {
    allowedUserId = new ObjectId().toHexString();
    ctx = await createTestApp({
      configOverrides: { OMNIO_ALLOWED_USER_IDS: [allowedUserId] },
      omnioInteractionService: null,
    });
  });

  after(async () => {
    await ctx.cleanup();
  });

  it("answers not allowed even to an allowlisted account, and does not register interactions", async () => {
    const user = await ctx.createUser({ userId: allowedUserId });

    const access = await ctx.app.inject({ method: "GET", url: "/voice/omnio/access", headers: auth(user) });
    const create = await ctx.app.inject({
      method: "POST",
      url: "/voice/omnio/interactions",
      headers: auth(user),
      payload: JSON.stringify({ primer: [] }),
    });

    assert.equal(access.statusCode, 200);
    assert.deepEqual(access.json(), { allowed: false });
    assert.equal(create.statusCode, 404);
  });

  it("refuses the voice summary to an account that is not allowlisted", async () => {
    const user = await ctx.createUser();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/sessions/voice-summary",
      headers: auth(user),
      payload: JSON.stringify({ transcript: "User: hi" }),
    });

    assert.equal(res.statusCode, 403);
  });
});

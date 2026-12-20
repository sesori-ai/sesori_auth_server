import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseSonioxCreateInteractionResponse,
  parseSonioxErrorType,
  sonioxCreateInteractionRequestSchema,
} from "../../src/api/soniox-interactions-api.js";

const responseFixture: unknown = JSON.parse(
  readFileSync(new URL("../fixtures/soniox-create-interaction-response.json", import.meta.url), "utf8"),
);

function fixtureWith(overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...(responseFixture as Record<string, unknown>), ...overrides };
}

describe("parseSonioxCreateInteractionResponse", () => {
  it("accepts the documented WebRTC response", () => {
    const parsed = parseSonioxCreateInteractionResponse({ body: responseFixture });

    assert.deepEqual(parsed, {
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
  });

  it("accepts an ICE server without credentials", () => {
    const parsed = parseSonioxCreateInteractionResponse({
      body: fixtureWith({ ice_servers: [{ urls: ["stun:stun.soniox.com:3478"] }] }),
    });

    assert.deepEqual(parsed?.iceServers, [{ urls: ["stun:stun.soniox.com:3478"] }]);
  });

  it("rejects a response without WebRTC details", () => {
    assert.equal(parseSonioxCreateInteractionResponse({ body: fixtureWith({ webrtc_url: null }) }), null);
    assert.equal(parseSonioxCreateInteractionResponse({ body: fixtureWith({ ice_servers: null }) }), null);
    assert.equal(parseSonioxCreateInteractionResponse({ body: fixtureWith({ ice_servers: [] }) }), null);
  });

  it("rejects missing or malformed fields", () => {
    assert.equal(parseSonioxCreateInteractionResponse({ body: fixtureWith({ temp_api_key: undefined }) }), null);
    assert.equal(parseSonioxCreateInteractionResponse({ body: fixtureWith({ temp_api_key: "" }) }), null);
    assert.equal(parseSonioxCreateInteractionResponse({ body: fixtureWith({ interaction_id: 42 }) }), null);
    assert.equal(parseSonioxCreateInteractionResponse({ body: fixtureWith({ expires_at: "tomorrow" }) }), null);
    assert.equal(parseSonioxCreateInteractionResponse({ body: fixtureWith({ webrtc_url: "not a url" }) }), null);
    assert.equal(
      parseSonioxCreateInteractionResponse({ body: fixtureWith({ ice_servers: [{ urls: "turn:x" }] }) }),
      null,
    );
    assert.equal(parseSonioxCreateInteractionResponse({ body: null }), null);
    assert.equal(parseSonioxCreateInteractionResponse({ body: "ok" }), null);
  });
});

describe("parseSonioxErrorType", () => {
  it("reads the documented error_type", () => {
    assert.equal(
      parseSonioxErrorType({
        body: { status_code: 403, error_type: "interactions_not_available_in_region", message: "No", request_id: "r" },
      }),
      "interactions_not_available_in_region",
    );
  });

  it("answers unknown for any other body", () => {
    assert.equal(parseSonioxErrorType({ body: null }), "unknown");
    assert.equal(parseSonioxErrorType({ body: { error_type: 7 } }), "unknown");
  });
});

describe("sonioxCreateInteractionRequestSchema", () => {
  it("rejects history beyond the documented 500 items", () => {
    const result = sonioxCreateInteractionRequestSchema.safeParse({
      model: "omnio-v1",
      voice: "Emma",
      instructions: "Be brief.",
      history: Array.from({ length: 501 }, () => ({ type: "agent_output", text: "hi" })),
    });

    assert.equal(result.success, false);
  });

  it("rejects a max_duration_ms above the 10 minute cap", () => {
    const result = sonioxCreateInteractionRequestSchema.safeParse({
      model: "omnio-v1",
      voice: "Emma",
      instructions: "Be brief.",
      max_duration_ms: 600_001,
    });

    assert.equal(result.success, false);
  });
});

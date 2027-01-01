import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createSonioxInteractionsClient,
  SonioxInteractionsClient,
} from "../../src/clients/soniox-interactions-client.js";
import { BadGatewayError } from "../../src/lib/errors.js";
import { OmnioInteractionService } from "../../src/services/omnio-interaction-service.js";
import { OMNIO_INSTRUCTIONS } from "../../src/services/omnio-instructions.js";
import { OmnioPrimerRole } from "../../src/types/omnio.js";
import { SonioxRegion } from "../../src/types/transcription.js";

function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));
}

type RecordedCall = { url: string; init: RequestInit };

function fakeFetch(args: { status: number; body: unknown; calls: RecordedCall[] }): typeof fetch {
  return async (input, init) => {
    args.calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(args.body), {
      status: args.status,
      headers: { "content-type": "application/json" },
    });
  };
}

describe("SonioxInteractionsClient through OmnioInteractionService", () => {
  it("sends the fixed Omnio config with the primer as history", async () => {
    const calls: RecordedCall[] = [];
    const client = new SonioxInteractionsClient({
      apiKey: "project-key",
      baseUrl: "https://api.soniox.com",
      fetchFn: fakeFetch({ status: 201, body: readFixture("soniox-create-interaction-response.json"), calls }),
    });
    const service = new OmnioInteractionService({ client, voice: "Emma", pseudonymizationKey: Buffer.alloc(32, 7) });

    const reply = await service.createInteraction({
      userId: "64b7f0c2a1b2c3d4e5f60718",
      primer: [
        { role: OmnioPrimerRole.User, text: "Can you check why the build failed?" },
        {
          role: OmnioPrimerRole.Assistant,
          text: "The build failed on a lint error in the settings view. I fixed it and pushed.",
        },
      ],
    });

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.equal(call.url, "https://api.soniox.com/v1/interactions");
    assert.equal(call.init.method, "POST");
    const headers = new Headers(call.init.headers);
    assert.equal(headers.get("authorization"), "Bearer project-key");
    assert.equal(headers.get("content-type"), "application/json");

    const sent = JSON.parse(String(call.init.body)) as Record<string, unknown>;
    assert.equal(sent.instructions, OMNIO_INSTRUCTIONS);
    const { instructions: _instructions, ...rest } = sent;
    assert.deepEqual(rest, readFixture("soniox-create-interaction-request.json"));

    assert.deepEqual(reply, {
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

  it("omits history when the primer is empty", async () => {
    const calls: RecordedCall[] = [];
    const client = new SonioxInteractionsClient({
      apiKey: "project-key",
      baseUrl: "https://api.soniox.com",
      fetchFn: fakeFetch({ status: 201, body: readFixture("soniox-create-interaction-response.json"), calls }),
    });
    const service = new OmnioInteractionService({ client, voice: "Emma", pseudonymizationKey: Buffer.alloc(32, 7) });

    await service.createInteraction({ userId: "64b7f0c2a1b2c3d4e5f60718", primer: [] });

    const sent = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    assert.equal("history" in sent, false);
  });

  it("fails with a bad gateway on a Soniox error status", async () => {
    const client = new SonioxInteractionsClient({
      apiKey: "project-key",
      baseUrl: "https://api.soniox.com",
      fetchFn: fakeFetch({
        status: 403,
        body: { status_code: 403, error_type: "interactions_not_available_in_region", message: "No", request_id: "r" },
        calls: [],
      }),
    });
    const service = new OmnioInteractionService({ client, voice: "Emma", pseudonymizationKey: Buffer.alloc(32, 7) });

    await assert.rejects(
      service.createInteraction({ userId: "64b7f0c2a1b2c3d4e5f60718", primer: [] }),
      (error: unknown) =>
        error instanceof BadGatewayError && /interactions_not_available_in_region/.test(error.debugMessage ?? ""),
    );
  });

  it("fails with a bad gateway on a malformed success body", async () => {
    const client = new SonioxInteractionsClient({
      apiKey: "project-key",
      baseUrl: "https://api.soniox.com",
      fetchFn: fakeFetch({ status: 201, body: { interaction_id: "x" }, calls: [] }),
    });
    const service = new OmnioInteractionService({ client, voice: "Emma", pseudonymizationKey: Buffer.alloc(32, 7) });

    await assert.rejects(
      service.createInteraction({ userId: "64b7f0c2a1b2c3d4e5f60718", primer: [] }),
      BadGatewayError,
    );
  });

  it("fails with a bad gateway when the request cannot reach Soniox", async () => {
    const client = new SonioxInteractionsClient({
      apiKey: "project-key",
      baseUrl: "https://api.soniox.com",
      fetchFn: async () => {
        throw new TypeError("fetch failed");
      },
    });
    const service = new OmnioInteractionService({ client, voice: "Emma", pseudonymizationKey: Buffer.alloc(32, 7) });

    await assert.rejects(
      service.createInteraction({ userId: "64b7f0c2a1b2c3d4e5f60718", primer: [] }),
      BadGatewayError,
    );
  });
});

describe("SonioxInteractionsClient error details", () => {
  it("keeps the provider's error message and body out of the error it throws", async () => {
    const leakedText = "tester@example.com said: deploy the secret billing fix";
    const failures = [
      fakeFetch({
        status: 400,
        body: { status_code: 400, error_type: "invalid_request", message: leakedText, request_id: "r" },
        calls: [],
      }),
      async () => {
        throw new TypeError(`fetch failed: ${leakedText}`);
      },
    ];

    for (const fetchFn of failures) {
      const client = new SonioxInteractionsClient({
        apiKey: "project-key",
        baseUrl: "https://api.soniox.com",
        fetchFn,
      });
      const service = new OmnioInteractionService({ client, voice: "Emma", pseudonymizationKey: Buffer.alloc(32, 7) });

      await assert.rejects(
        service.createInteraction({ userId: "64b7f0c2a1b2c3d4e5f60718", primer: [] }),
        (error: unknown) => {
          assert.ok(error instanceof BadGatewayError);
          assert.equal(error.nestedError, undefined);
          assert.ok(!(error.debugMessage ?? "").includes("tester@example.com"));
          return true;
        },
      );
    }
  });
});

describe("createSonioxInteractionsClient", () => {
  it("builds a client for the US region with a key", () => {
    assert.ok(createSonioxInteractionsClient({ apiKey: "key", region: SonioxRegion.Us }));
  });

  it("refuses the EU region, where Omnio is not available", () => {
    assert.equal(createSonioxInteractionsClient({ apiKey: "key", region: SonioxRegion.Eu }), null);
  });

  it("refuses when no Soniox key is configured", () => {
    assert.equal(createSonioxInteractionsClient({ apiKey: undefined, region: SonioxRegion.Us }), null);
  });
});

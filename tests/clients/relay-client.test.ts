import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { RelayCallRejectedError, RelayClient, RelayUnavailableError } from "../../src/clients/relay-client.js";

const client = new RelayClient({ relayUrl: "wss://relay.example.com", secret: "shared-secret" });
const SIGNED_OUT = { userId: "user-1", tokensIssuedUpTo: 1_767_200_000, tokensExpireAt: 1_767_200_900 };

describe("RelayClient", () => {
  afterEach(() => {
    mock.restoreAll();
  });

  it("posts both calls to the relay's host with the shared secret", async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    mock.method(globalThis, "fetch", async (url: URL, init?: RequestInit) => {
      requests.push({ url: url.href, init });
      return new Response(null, { status: 204 });
    });

    await client.accountSignedOut(SIGNED_OUT);
    await client.bridgeRemoved({ userId: "user-1", bridgeId: "br_12345678" });

    assert.deepEqual(
      requests.map((request) => [request.url, request.init?.method, JSON.parse(String(request.init?.body))]),
      [
        ["https://relay.example.com/internal/account-signed-out", "POST", SIGNED_OUT],
        ["https://relay.example.com/internal/bridge-removed", "POST", { userId: "user-1", bridgeId: "br_12345678" }],
      ],
    );
    for (const request of requests) {
      assert.equal(new Headers(request.init?.headers).get("x-relay-secret"), "shared-secret");
    }
  });

  it("tells a refusal from a relay that is not available", async () => {
    let status = 404;
    mock.method(globalThis, "fetch", async () => new Response("404 page not found", { status }));

    await assert.rejects(client.accountSignedOut(SIGNED_OUT), RelayCallRejectedError);
    status = 503;
    await assert.rejects(client.accountSignedOut(SIGNED_OUT), RelayUnavailableError);
  });
});

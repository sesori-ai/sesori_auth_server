import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { RelayCallRejectedError, RelayUnavailableError } from "../../src/clients/relay-client.js";
import { RelayConnectionService } from "../../src/services/relay-connection-service.js";
import { FakeRelay } from "../helpers/fake-relay.js";

function createService(): { relay: FakeRelay; failures: unknown[]; service: RelayConnectionService } {
  const relay = new FakeRelay();
  const failures: unknown[] = [];
  const service = new RelayConnectionService({
    relay,
    onCallFailed: ({ error }) => failures.push(error),
    retryDelaysMs: [0, 0],
  });
  return { relay, failures, service };
}

describe("RelayConnectionService", () => {
  afterEach(() => {
    mock.restoreAll();
  });

  it("repeats a failed call with the moment of the sign-out, not of the retry", async () => {
    const { relay, failures, service } = createService();
    relay.errors.push(new RelayUnavailableError(), new TypeError("fetch failed"));
    let now = 1_767_200_000_900;
    mock.method(Date, "now", () => now);

    service.closeForAccount({ userId: "user-1" });
    now += 5_000;
    await service.dispose();

    const expected = { userId: "user-1", tokensIssuedUpTo: 1_767_200_000, tokensExpireAt: 1_767_200_900 };
    assert.deepEqual(relay.accountCalls, [expected, expected, expected]);
    assert.deepEqual(failures, []);
  });

  it("gives up after three attempts and logs the error type only", async () => {
    const { relay, failures, service } = createService();
    const warn = mock.method(console, "warn", () => undefined);
    relay.errors.push(new RelayUnavailableError(), new RelayUnavailableError(), new RelayUnavailableError());

    service.closeForBridge({ userId: "user-1", bridgeId: "br_12345678" });
    await service.dispose();

    assert.equal(relay.bridgeCalls.length, 3);
    assert.equal(failures.length, 1);
    assert.deepEqual(
      warn.mock.calls.map((call) => call.arguments),
      [["[Relay] Closing connections failed", { errorType: "RelayUnavailableError" }]],
    );
  });

  it("does not repeat a call the relay refuses, such as one it does not know yet", async () => {
    const { relay, failures, service } = createService();
    mock.method(console, "warn", () => undefined);
    relay.errors.push(new RelayCallRejectedError());

    service.closeForAccount({ userId: "user-1" });
    await service.dispose();

    assert.equal(relay.accountCalls.length, 1);
    assert.equal(failures.length, 1);
  });
});

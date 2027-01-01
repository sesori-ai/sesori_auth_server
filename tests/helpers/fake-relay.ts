import type { AccountSignedOutArgs, BridgeRemovedArgs, RelayConnectionCloser } from "../../src/clients/relay-client.js";

/** Records the calls; each one fails with the next entry of `errors`, if any is left. */
export class FakeRelay implements RelayConnectionCloser {
  readonly accountCalls: AccountSignedOutArgs[] = [];
  readonly bridgeCalls: BridgeRemovedArgs[] = [];
  readonly errors: Error[] = [];

  async accountSignedOut(args: AccountSignedOutArgs): Promise<void> {
    this.accountCalls.push(args);
    this.#failNext();
  }

  async bridgeRemoved(args: BridgeRemovedArgs): Promise<void> {
    this.bridgeCalls.push(args);
    this.#failNext();
  }

  #failNext(): void {
    const error = this.errors.shift();
    if (error) {
      throw error;
    }
  }
}

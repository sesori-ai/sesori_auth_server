import { setTimeout as delay } from "node:timers/promises";
import { RelayCallRejectedError, type RelayConnectionCloser } from "../clients/relay-client.js";
import { safeErrorType } from "../lib/errors.js";
import { ACCESS_TOKEN_TTL_SECONDS } from "./token-service.js";

// Three attempts of at most 3 s each, so one call is over within 13 s.
const RETRY_DELAYS_MS = [1_000, 3_000];

/**
 * Asks the relay to close open connections when sign-ins end. The calls run in the background: signing out never waits
 * for the relay and never fails because of it.
 */
export class RelayConnectionService {
  readonly #relay: RelayConnectionCloser;
  readonly #onCallFailed: (args: { error: unknown }) => void;
  readonly #retryDelaysMs: readonly number[];
  readonly #inFlight = new Set<Promise<void>>();

  constructor(deps: {
    relay: RelayConnectionCloser;
    onCallFailed: (args: { error: unknown }) => void;
    retryDelaysMs?: readonly number[];
  }) {
    this.#relay = deps.relay;
    this.#onCallFailed = deps.onCallFailed;
    this.#retryDelaysMs = deps.retryDelaysMs ?? RETRY_DELAYS_MS;
  }

  /** Every sign-in of the account just ended. Fixing the moment here lets a retry spare a sign-in made in between. */
  closeForAccount(args: { userId: string }): void {
    const tokensIssuedUpTo = Math.floor(Date.now() / 1000);
    const tokensExpireAt = tokensIssuedUpTo + ACCESS_TOKEN_TTL_SECONDS;
    this.#start(() => this.#relay.accountSignedOut({ userId: args.userId, tokensIssuedUpTo, tokensExpireAt }));
  }

  /** One computer was removed; the account's other connections stay open. */
  closeForBridge(args: { userId: string; bridgeId: string }): void {
    this.#start(() => this.#relay.bridgeRemoved(args));
  }

  /** Waits for the calls in flight; never rejects. */
  async dispose(): Promise<void> {
    await Promise.all(this.#inFlight);
  }

  #start(call: () => Promise<void>): void {
    const running = this.#callWithRetries(call).finally(() => this.#inFlight.delete(running));
    this.#inFlight.add(running);
  }

  async #callWithRetries(call: () => Promise<void>): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await call();
        return;
      } catch (error) {
        const retryDelayMs = this.#retryDelaysMs[attempt];
        if (retryDelayMs === undefined || error instanceof RelayCallRejectedError) {
          console.warn("[Relay] Closing connections failed", { errorType: safeErrorType({ error }) });
          this.#onCallFailed({ error });
          return;
        }

        await delay(retryDelayMs);
      }
    }
  }
}

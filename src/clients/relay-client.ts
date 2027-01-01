const RELAY_CALL_TIMEOUT_MS = 3_000;

/** The relay refused the call for good: an older relay without it (404), another shared secret, or a malformed body. */
export class RelayCallRejectedError extends Error {
  override readonly name = "RelayCallRejectedError";
}

/** The relay answered with a server error, for example while it restarts. */
export class RelayUnavailableError extends Error {
  override readonly name = "RelayUnavailableError";
}

export type AccountSignedOutArgs = {
  userId: string;
  /** Unix seconds, compared with the access tokens' `iat`. */
  tokensIssuedUpTo: number;
  /** Unix seconds when the last of those tokens has expired. */
  tokensExpireAt: number;
};

export type BridgeRemovedArgs = { userId: string; bridgeId: string };

/** The calls that close relay connections; tests substitute a fake. */
export interface RelayConnectionCloser {
  accountSignedOut(args: AccountSignedOutArgs): Promise<void>;
  bridgeRemoved(args: BridgeRemovedArgs): Promise<void>;
}

/**
 * Calls the relay's `/internal/*` endpoints with the shared secret the relay sends on its own reports to us. Errors
 * never carry the account, the address or the secret.
 */
export class RelayClient implements RelayConnectionCloser {
  readonly #baseUrl: string;
  readonly #secret: string;

  /** `relayUrl` is the `ws(s)://` address; the calls go to the same host over `http(s)://`. */
  constructor(config: { relayUrl: string; secret: string }) {
    this.#baseUrl = config.relayUrl.replace(/^ws/, "http");
    this.#secret = config.secret;
  }

  async accountSignedOut(args: AccountSignedOutArgs): Promise<void> {
    await this.#post({ path: "/internal/account-signed-out", body: args });
  }

  async bridgeRemoved(args: BridgeRemovedArgs): Promise<void> {
    await this.#post({ path: "/internal/bridge-removed", body: args });
  }

  async #post(args: { path: string; body: AccountSignedOutArgs | BridgeRemovedArgs }): Promise<void> {
    const response = await fetch(new URL(args.path, this.#baseUrl), {
      method: "POST",
      headers: { "X-Relay-Secret": this.#secret, "Content-Type": "application/json" },
      body: JSON.stringify(args.body),
      signal: AbortSignal.timeout(RELAY_CALL_TIMEOUT_MS),
    });
    if (response.ok) {
      return;
    }

    if (response.status >= 500) {
      throw new RelayUnavailableError();
    }

    throw new RelayCallRejectedError();
  }
}

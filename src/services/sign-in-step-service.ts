import { safeErrorType } from "../lib/errors.js";
import { OAuthClientType } from "../models/api.js";
import { SignInOrigin, type SignInStep, type SignInStepCount } from "../models/sign-in-step.js";
import { todayUtcDateKey } from "../repositories/daily-usage-repo.js";
import type { SignInStepRepository } from "../repositories/sign-in-step-repo.js";
import type { AccountStatus } from "../types/account.js";
import type { OAuthProviderName } from "../types/oauth.js";

/** Counts how far browser sign-ins get. Never stores an account, address, device, session or time. */
export class SignInStepService {
  readonly #repo: SignInStepRepository;
  readonly #pendingWrites = new Set<Promise<void>>();

  constructor(deps: { signInStepRepo: SignInStepRepository }) {
    this.#repo = deps.signInStepRepo;
  }

  /** Fire and forget: the page never waits for the write, and a failed write is only logged. */
  record(args: {
    step: SignInStep;
    provider: OAuthProviderName;
    clientType: OAuthClientType | undefined;
    account: AccountStatus;
  }): void {
    const { step, provider, clientType, account } = args;
    const write = this.#repo
      .increment({ day: todayUtcDateKey(), step, provider, origin: toSignInOrigin(clientType), account })
      .catch((error: unknown) => {
        console.error("[SignInSteps] write failed", { errorType: safeErrorType({ error }) });
      })
      .finally(() => this.#pendingWrites.delete(write));
    this.#pendingWrites.add(write);
  }

  list(): Promise<SignInStepCount[]> {
    return this.#repo.list();
  }

  /** Resolves once the writes in flight are done. Shutdown calls it after the last answer, before MongoDB closes. */
  async drain(): Promise<void> {
    await Promise.all(this.#pendingWrites);
  }
}

function toSignInOrigin(clientType: OAuthClientType | undefined): SignInOrigin {
  switch (clientType) {
    case OAuthClientType.App:
    case OAuthClientType.AppIOS:
    case OAuthClientType.AppAndroid:
      return SignInOrigin.App;
    case OAuthClientType.AppMacOS:
    case OAuthClientType.AppWindows:
    case OAuthClientType.AppLinux:
      return SignInOrigin.Desktop;
    case OAuthClientType.Bridge:
    case OAuthClientType.BridgeMacOS:
    case OAuthClientType.BridgeWindows:
    case OAuthClientType.BridgeLinux:
      return SignInOrigin.Bridge;
    case undefined:
      return SignInOrigin.Unknown;
  }
}

import crypto from "node:crypto";
import { once } from "node:events";
import argon2 from "argon2";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import type { AppleAccessRevoker } from "../clients/auth/apple-client.js";
import { AccountDeletionRefusedError, safeErrorType } from "../lib/errors.js";
import {
  AccountDeletionRefusal,
  AppleAccess,
  type DeletionPassReply,
  DeletionProofStatus,
} from "../models/account-deletion.js";
import type { DeviceInfo, OAuthClientType } from "../models/api.js";
import type { OAuthAccountRepository } from "../repositories/oauth-account-repo.js";
import type { PasswordAccountRepository } from "../repositories/password-account-repo.js";
import { type OAuthIdentity, OAuthProviderName } from "../types/oauth.js";
import type { AccountDeletionService } from "./account-deletion-service.js";

const VALID_FOR_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 10_000;
const APPLE_REVOKE_ATTEMPTS = 2;

/** Lets Sesori end its access at Apple. Kept in memory only, and forgotten with the pass. */
type AppleGrant = { refreshToken: string; clientId: string };

type DeletionPass = {
  readonly userId: string;
  readonly expiresAt: number;
  readonly isApple: boolean;
  appleGrant: AppleGrant | null;
  /** The deletion this pass started. A repeated request gets the same answer. */
  deletion: Promise<AppleAccess> | null;
};

export type DeletionProofSession = {
  readonly state: string;
  readonly userId: string;
  readonly provider: OAuthProviderName;
  readonly providerUserId: string;
  readonly accountName: string | null;
  readonly clientType: OAuthClientType | undefined;
  readonly device: DeviceInfo | undefined;
  readonly pkceVerifier: string;
  readonly expiresAt: number;
  /** Needed to press a button on the page, which is only shown after the right account signed in. */
  readonly confirmationToken: string;
  /** Aborted once the status is final, which wakes the waiting app. */
  readonly settled: AbortController;
  status: Exclude<DeletionProofStatus, DeletionProofStatus.Expired>;
  isRightAccount: boolean;
  appleGrant: AppleGrant | null;
  exchange: { code: string; done: Promise<void> } | null;
  pass: DeletionPassReply | null;
};

/**
 * Proves that the person who asks for a deletion can sign in to the account, and exchanges that proof for a pass: valid
 * for 10 minutes, for this account and only for its deletion. No proof creates an account or issues tokens.
 *
 * Everything lives in this process, like the pending sign-ins (single instance). A restart only means proving again.
 */
export class AccountDeletionProofService {
  readonly #oauthAccountRepo: OAuthAccountRepository;
  readonly #passwordAccountRepo: PasswordAccountRepository;
  readonly #accountDeletionService: AccountDeletionService;
  readonly #apple: AppleAccessRevoker;
  readonly #clock: () => number;
  readonly #sessionsByState = new LRUCache<string, DeletionProofSession>({ max: MAX_ENTRIES });
  readonly #statesByTokenHash = new LRUCache<string, string>({ max: MAX_ENTRIES });
  readonly #passes = new LRUCache<string, DeletionPass>({ max: MAX_ENTRIES });
  readonly #released = new AbortController();

  constructor(deps: {
    oauthAccountRepo: OAuthAccountRepository;
    passwordAccountRepo: PasswordAccountRepository;
    accountDeletionService: AccountDeletionService;
    apple: AppleAccessRevoker;
    clock?: () => number;
  }) {
    this.#oauthAccountRepo = deps.oauthAccountRepo;
    this.#passwordAccountRepo = deps.passwordAccountRepo;
    this.#accountDeletionService = deps.accountDeletionService;
    this.#apple = deps.apple;
    this.#clock = deps.clock ?? Date.now;
  }

  get isShuttingDown(): boolean {
    return this.#released.signal.aborted;
  }

  async startInBrowser(args: {
    userId: string;
    tokenHash: string;
    state: string;
    pkceVerifier: string;
    clientType: OAuthClientType | undefined;
    device: DeviceInfo | undefined;
  }): Promise<{ provider: OAuthProviderName; expiresIn: number }> {
    const account = await this.#oauthAccountRepo.findByUserId(args.userId);
    if (!account) {
      throw new AccountDeletionRefusedError({ refusal: AccountDeletionRefusal.BrowserProofUnavailable });
    }

    const provider = z.enum(OAuthProviderName).parse(account.provider);

    const replaced = this.#statesByTokenHash.get(args.tokenHash);
    if (replaced) {
      this.#sessionsByState.delete(replaced);
    }
    this.#statesByTokenHash.set(args.tokenHash, args.state);
    this.#sessionsByState.set(args.state, {
      state: args.state,
      userId: args.userId,
      provider,
      providerUserId: account.providerUserId,
      accountName: account.providerUsername ?? account.email ?? null,
      clientType: args.clientType,
      device: args.device,
      pkceVerifier: args.pkceVerifier,
      expiresAt: this.#clock() + VALID_FOR_MS,
      confirmationToken: crypto.randomBytes(32).toString("hex"),
      settled: new AbortController(),
      status: DeletionProofStatus.Pending,
      isRightAccount: false,
      appleGrant: null,
      exchange: null,
      pass: null,
    });
    return { provider, expiresIn: VALID_FOR_MS / 1000 };
  }

  findByState(args: { state: string }): DeletionProofSession | null {
    const session = this.#sessionsByState.get(args.state);
    return session && session.expiresAt > this.#clock() ? session : null;
  }

  /** Another proof for the same account may have finished meanwhile, on this device or another one. */
  isDeleted(args: { session: DeletionProofSession }): Promise<boolean> {
    return this.#accountDeletionService.isRecorded({ userId: args.session.userId });
  }

  /** The provider sent the person back. A reload repeats the same code, which the provider accepts only once. */
  async handleProviderReturn(args: {
    session: DeletionProofSession;
    code: string;
    clientId: string;
    authenticate: () => Promise<{ identity: OAuthIdentity; refreshToken: string | null }>;
  }): Promise<void> {
    const { session, code } = args;
    if (session.status !== DeletionProofStatus.Pending) {
      return;
    }
    if (session.exchange?.code !== code) {
      session.exchange = { code, done: this.#checkAccount(args) };
    }
    await session.exchange.done;
  }

  async #checkAccount(args: {
    session: DeletionProofSession;
    clientId: string;
    authenticate: () => Promise<{ identity: OAuthIdentity; refreshToken: string | null }>;
  }): Promise<void> {
    const { session } = args;
    try {
      const { identity, refreshToken } = await args.authenticate();
      if (identity.providerUserId !== session.providerUserId) {
        this.#settle({ session, status: DeletionProofStatus.DifferentAccount });
        return;
      }
      session.isRightAccount = true;
      if (session.provider === OAuthProviderName.Apple && refreshToken) {
        session.appleGrant = { refreshToken, clientId: args.clientId };
      }
    } catch (error) {
      console.warn("[AccountDeletion] Browser proof failed", {
        provider: session.provider,
        errorType: safeErrorType({ error }),
      });
      // A return that fails leaves the page of an earlier, good one usable.
      if (!session.isRightAccount) {
        this.fail({ session });
      }
    }
  }

  /** False when the button doesn't belong to the page this proof showed. */
  confirm(args: { session: DeletionProofSession; confirmationToken: string }): boolean {
    const { session } = args;
    if (!this.#canPress(args)) {
      return false;
    }
    session.pass = this.#issuePass({
      userId: session.userId,
      isApple: session.provider === OAuthProviderName.Apple,
      appleGrant: session.appleGrant,
    });
    this.#settle({ session, status: DeletionProofStatus.Complete });
    return true;
  }

  cancel(args: { session: DeletionProofSession; confirmationToken: string }): boolean {
    if (!this.#canPress(args)) {
      return false;
    }
    this.deny(args);
    return true;
  }

  deny(args: { session: DeletionProofSession }): void {
    this.#settle({ ...args, status: DeletionProofStatus.Denied });
  }

  fail(args: { session: DeletionProofSession }): void {
    this.#settle({ ...args, status: DeletionProofStatus.Error });
  }

  #canPress(args: { session: DeletionProofSession; confirmationToken: string }): boolean {
    return (
      args.session.status === DeletionProofStatus.Pending &&
      args.session.isRightAccount &&
      args.confirmationToken === args.session.confirmationToken
    );
  }

  #settle(args: { session: DeletionProofSession; status: DeletionProofSession["status"] }): void {
    if (args.session.status !== DeletionProofStatus.Pending) {
      return;
    }
    args.session.status = args.status;
    args.session.appleGrant = null;
    args.session.settled.abort();
  }

  /** Waits until the proof has a result, the time is over, the app hangs up or the server stops. */
  async waitForResult(args: {
    userId: string;
    tokenHash: string;
    timeoutMs: number;
    abortSignal: AbortSignal;
  }): Promise<DeletionProofSession | null> {
    const state = this.#statesByTokenHash.get(args.tokenHash);
    const session = state ? this.findByState({ state }) : null;
    if (!session || session.userId !== args.userId) {
      return null;
    }

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), args.timeoutMs);
    try {
      const wake = AbortSignal.any([session.settled.signal, this.#released.signal, args.abortSignal, timeout.signal]);
      if (!wake.aborted) {
        await once(wake, "abort");
      }
    } finally {
      clearTimeout(timer);
    }
    return this.findByState({ state: session.state });
  }

  /** Wakes every waiting app at shutdown; it asks again and learns that the proof is over. */
  releaseWaiters(): void {
    this.#released.abort();
  }

  /** The system sheet of an iPhone or iPad. */
  async proveWithApple(args: {
    userId: string;
    identity: OAuthIdentity;
    clientId: string;
    authorizationCode: string | null;
  }): Promise<DeletionPassReply> {
    const account = await this.#oauthAccountRepo.findByUserId(args.userId);
    if (account?.provider !== OAuthProviderName.Apple || account.providerUserId !== args.identity.providerUserId) {
      throw new AccountDeletionRefusedError({ refusal: AccountDeletionRefusal.DifferentAccount });
    }

    let refreshToken: string | null = null;
    if (args.authorizationCode) {
      try {
        refreshToken = await this.#apple.exchangeNativeCode({ code: args.authorizationCode, clientId: args.clientId });
      } catch (error) {
        this.#warnAboutApple({ error });
      }
    }
    return this.#issuePass({
      userId: args.userId,
      isApple: true,
      appleGrant: refreshToken ? { refreshToken, clientId: args.clientId } : null,
    });
  }

  async proveWithPassword(args: { userId: string; password: string }): Promise<DeletionPassReply> {
    const account = await this.#passwordAccountRepo.findByUserId(args.userId);
    if (!account || !(await argon2.verify(account.passwordHash, args.password))) {
      throw new AccountDeletionRefusedError({ refusal: AccountDeletionRefusal.ProofRejected });
    }
    return this.#issuePass({ userId: args.userId, isApple: false, appleGrant: null });
  }

  #issuePass(args: Pick<DeletionPass, "userId" | "isApple" | "appleGrant">): DeletionPassReply {
    const deletionPass = crypto.randomBytes(32).toString("base64url");
    this.#passes.set(deletionPass, { ...args, expiresAt: this.#clock() + VALID_FOR_MS, deletion: null });
    return { deletionPass, expiresIn: VALID_FOR_MS / 1000 };
  }

  /** Rejects only while nothing is recorded; the same pass may then be sent again. */
  async deleteAccount(args: { userId: string; deletionPass: string }): Promise<AppleAccess> {
    const pass = this.#passes.get(args.deletionPass);
    if (!pass || pass.userId !== args.userId || pass.expiresAt <= this.#clock()) {
      if (await this.#accountDeletionService.isRecorded({ userId: args.userId })) {
        // Whether it was an Apple account isn't known any more.
        return AppleAccess.NotApplicable;
      }
      throw new AccountDeletionRefusedError({ refusal: AccountDeletionRefusal.DeletionPassInvalid });
    }

    pass.deletion ??= this.#delete({ pass });
    try {
      return await pass.deletion;
    } catch (error) {
      pass.deletion = null;
      throw error;
    }
  }

  async #delete(args: { pass: DeletionPass }): Promise<AppleAccess> {
    const { pass } = args;
    await this.#accountDeletionService.deleteAccount({ userId: pass.userId });

    if (!pass.isApple) {
      return AppleAccess.NotApplicable;
    }
    const grant = pass.appleGrant;
    pass.appleGrant = null;
    if (!grant) {
      return AppleAccess.NotRemoved;
    }
    for (let attempt = 1; attempt <= APPLE_REVOKE_ATTEMPTS; attempt += 1) {
      try {
        await this.#apple.revoke(grant);
        return AppleAccess.Removed;
      } catch (error) {
        this.#warnAboutApple({ error });
      }
    }
    return AppleAccess.NotRemoved;
  }

  #warnAboutApple(args: { error: unknown }): void {
    console.warn("[AccountDeletion] Apple access not removed", { errorType: safeErrorType(args) });
  }
}

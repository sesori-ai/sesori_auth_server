import { safeErrorType } from "../lib/errors.js";
import { legacyFirebaseAnalyticsUserIdFor, productAnalyticsUserKeyFor } from "../lib/product-analytics-user-key.js";
import { AccountDeletionStage, type OpenAccountDeletionsReply } from "../models/account-deletion.js";
import type { AccountDataRepository } from "../repositories/account-data-repo.js";
import type { AccountDeletionRepository, AccountDeletionWork } from "../repositories/account-deletion-repo.js";
import type { UserRepository } from "../repositories/user-repo.js";
import type { RelayConnectionService } from "./relay-connection-service.js";
import { ACCESS_TOKEN_TTL_SECONDS } from "./token-service.js";

// Far longer than one pass takes. A pass that failed or died is taken up again once its lease is over.
const LEASE_MS = 5 * 60 * 1000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
// An access token can still write until it expires. The second clean-up comes after the last one did.
const CLEAN_UP_DELAY_MS = ACCESS_TOKEN_TTL_SECONDS * 1000 + 5 * 60 * 1000;

/**
 * Deletes an account. The deletion is recorded first, with the statistics keys, because they need the account id. Every
 * step after that can run twice, so a pass that stopped is simply run again by the sweep. Logs name no account.
 */
export class AccountDeletionService {
  readonly #deletionRepo: AccountDeletionRepository;
  readonly #dataRepo: AccountDataRepository;
  readonly #userRepo: UserRepository;
  readonly #relayConnectionService: RelayConnectionService;
  readonly #pseudonymizationKey: Uint8Array;
  readonly #onPassFailed: (args: { error: unknown }) => void;
  readonly #clock: () => Date;
  readonly #running = new Set<Promise<void>>();
  #sweepTimer: NodeJS.Timeout | null = null;
  #runningSweep: Promise<void> | null = null;
  #disposed = false;

  constructor(deps: {
    deletionRepo: AccountDeletionRepository;
    dataRepo: AccountDataRepository;
    userRepo: UserRepository;
    relayConnectionService: RelayConnectionService;
    pseudonymizationKey: Uint8Array;
    onPassFailed: (args: { error: unknown }) => void;
    clock?: () => Date;
  }) {
    this.#deletionRepo = deps.deletionRepo;
    this.#dataRepo = deps.dataRepo;
    this.#userRepo = deps.userRepo;
    this.#relayConnectionService = deps.relayConnectionService;
    this.#pseudonymizationKey = deps.pseudonymizationKey;
    this.#onPassFailed = deps.onPassFailed;
    this.#clock = deps.clock ?? (() => new Date());
  }

  /**
   * Rejects only when the deletion could not be recorded, so nothing happened. Once recorded, a failing step is left to
   * the sweep. Calling it again for the same account does nothing.
   */
  async deleteAccount(args: { userId: string }): Promise<void> {
    const now = this.#clock();
    const work = await this.#deletionRepo.insertLeased({
      userId: args.userId,
      keys: {
        userKey: productAnalyticsUserKeyFor({ userId: args.userId, pseudonymizationKey: this.#pseudonymizationKey }),
        legacyFirebaseUserId: legacyFirebaseAnalyticsUserIdFor({ userId: args.userId }),
      },
      now,
      leaseUntil: new Date(now.getTime() + LEASE_MS),
    });
    if (work) {
      await this.#runPass({ work });
    }
  }

  isRecorded(args: { userId: string }): Promise<boolean> {
    return this.#deletionRepo.isRecorded(args);
  }

  countOpen(): Promise<OpenAccountDeletionsReply> {
    return this.#deletionRepo.countOpen({ now: this.#clock() });
  }

  /** Sweeps now and then every SWEEP_INTERVAL_MS; a sweep never overlaps a running one. */
  start(): void {
    this.#sweepInBackground();
    this.#sweepTimer = setInterval(() => this.#sweepInBackground(), SWEEP_INTERVAL_MS);
    this.#sweepTimer.unref();
  }

  /** Waits for the passes in flight; never rejects. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
    await this.#runningSweep;
    await Promise.all(this.#running);
  }

  /** Takes up every deletion that stopped half-way and every second clean-up that is due. */
  async sweep(): Promise<void> {
    while (!this.#disposed) {
      const now = this.#clock();
      const work = await this.#deletionRepo.claimNextDue({ now, leaseUntil: new Date(now.getTime() + LEASE_MS) });
      if (!work) {
        return;
      }
      // A failed one keeps its lease, so it can't be claimed again by this sweep and doesn't hold up the others.
      await this.#runPass({ work });
    }
  }

  #sweepInBackground(): void {
    if (this.#disposed || this.#runningSweep) {
      return;
    }
    this.#runningSweep = this.sweep()
      .catch((error: unknown) => this.#reportFailure({ error }))
      .finally(() => {
        this.#runningSweep = null;
      });
  }

  #runPass(args: { work: AccountDeletionWork }): Promise<void> {
    const running = this.#pass(args)
      .catch((error: unknown) => this.#reportFailure({ error }))
      .finally(() => this.#running.delete(running));
    this.#running.add(running);
    return running;
  }

  async #pass(args: { work: AccountDeletionWork }): Promise<void> {
    const { id, stage, userId, userKey } = args.work;
    const account = { userId, userKey };

    if (stage === AccountDeletionStage.Delete) {
      await this.#userRepo.incrementTokenVersion(userId);
      // Before the relay call, which covers every token issued until then.
      await this.#dataRepo.deleteSignIns(account);
      this.#relayConnectionService.closeForAccount({ userId });
    }

    const links = await this.#dataRepo.findOutsideLinks({ userId });
    await this.#deletionRepo.addOutsideLinks({ id, links });
    await this.#dataRepo.deleteAll({ account, savedReportIds: links.issueReports.map((report) => report.reportId) });

    const now = this.#clock();
    switch (stage) {
      case AccountDeletionStage.Delete:
        await this.#deletionRepo.scheduleCleanUp({ id, dueAt: new Date(now.getTime() + CLEAN_UP_DELAY_MS) });
        return;
      case AccountDeletionStage.CleanUp:
        await this.#deletionRepo.finishDatabase({ id, at: now });
        return;
      case AccountDeletionStage.DatabaseDone:
        return;
    }
  }

  #reportFailure(args: { error: unknown }): void {
    console.error("[AccountDeletion] Pass failed, the sweep tries again", { errorType: safeErrorType(args) });
    this.#onPassFailed(args);
  }
}

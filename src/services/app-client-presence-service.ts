import { DeviceTokenKind, type DevicePlatform, type NotificationPermission } from "../models/device.js";
import type { DeviceTokenRepository } from "../repositories/device-token-repo.js";

type RegistrationWaiter = {
  userId: string;
  promise: Promise<boolean | null>;
  resolve: (registered: boolean | null) => void;
  reject: (error: unknown) => void;
  timeout: ReturnType<typeof setTimeout>;
  abortSignal: AbortSignal;
  abortListener: () => void;
  settled: boolean;
};

enum OutcomeKind {
  Registered = "registered",
  Aborted = "aborted",
  Deadline = "deadline",
  Error = "error",
}

type ReadOutcome =
  | { kind: OutcomeKind.Registered; registered: boolean }
  | { kind: OutcomeKind.Aborted }
  | { kind: OutcomeKind.Deadline }
  | { kind: OutcomeKind.Error; error: unknown };
type WaitOutcome = Exclude<ReadOutcome, { kind: OutcomeKind.Deadline }>;

/**
 * Thrown by `waitForRegistration` when the initial repository read does not
 * complete before the absolute deadline. Deliberately distinct from a normal
 * wait timeout (which resolves `false`): a deadline hit before the first read
 * settles means absence was never confirmed, and the route surfaces it as a
 * 500 instead of serializing a false `{ registered: false }`.
 */
export class AppClientPresenceInitialReadTimeout extends Error {
  constructor() {
    super("App-client presence initial read exceeded its deadline");
    this.name = "AppClientPresenceInitialReadTimeout";
  }
}

/**
 * Thrown by `waitForRegistration` when shutdown releases an active waiter or
 * when the wait begins after `releaseWaiters` has run. Shutdown releases
 * waiters before `app.close()`, so the server keeps serving requests through
 * this window; answering them `false` would conflate an early shutdown release
 * with an ordinary timeout. The route surfaces it as a retryable 503, the same
 * signal `PendingAuthStatus.Shutdown` gives the OAuth long poll.
 */
export class AppClientPresenceShuttingDown extends Error {
  constructor() {
    super("App-client presence waits are released for shutdown");
    this.name = "AppClientPresenceShuttingDown";
  }
}

/**
 * Tracks whether a user has at least one registered app-client device token
 * and lets in-flight HTTP long polls wait for the first registration.
 *
 * `#waitersByUserId` is entirely process-local: waiters are only woken on the
 * instance that commits the token upsert, and they do not survive restarts
 * (an open long poll ends with its connection; no wake is delivered).
 * Horizontal scaling requires distributing the wake signal — see
 * AGENTS.md SCALING CONSTRAINTS. State is bounded by concurrent open
 * requests: every completion path funnels through `#completeWaiter`, which
 * removes the waiter and deletes drained per-user entries.
 *
 * Waiter lifecycle (per `waitForRegistration` call):
 *   1. The initial repository read races the absolute deadline and the
 *      caller's abort signal.
 *   2. On a false read, a waiter is stored and a recheck fires immediately to
 *      close the registration-between-read-and-storage race window.
 *   3. `registerToken` resolves all waiters for the user as `true` — but only
 *      after the durable upsert succeeds; a failed upsert wakes no one.
 *   4. The remaining-budget timer resolves `false`; shutdown rejects with
 *      `AppClientPresenceShuttingDown`; the abort signal resolves `null`
 *      (client gone — the route must not serialize a reply).
 */
export class AppClientPresenceService {
  readonly #deviceTokenRepo: DeviceTokenRepository;
  readonly #waitersByUserId = new Map<string, Set<RegistrationWaiter>>();
  readonly #activeReads = new Set<Promise<unknown>>();
  #released = false;

  constructor(params: { deviceTokenRepo: DeviceTokenRepository }) {
    this.#deviceTokenRepo = params.deviceTokenRepo;
  }

  /**
   * Durably upserts the device token, then wakes every in-flight waiter for
   * `userId` with `true`. If the upsert throws, no waiter is notified — the
   * database write must succeed before presence is asserted.
   *
   * A Firebase Installation ID then replaces this user's registration tokens
   * for the same `deviceId`, plus those with no `deviceId` (apps before
   * v1.8.0 never sent one), so the device gets each push once. Another
   * pre-1.8.0 device of the user loses its row until it registers again,
   * and for good if that install is never opened again.
   * A FID without a `deviceId` cannot tell its own rows apart, so it
   * deletes nothing. Waiters wake before that cleanup: the device is
   * registered either way.
   */
  async registerToken(params: {
    userId: string;
    token: string;
    kind: DeviceTokenKind;
    platform: DevicePlatform;
    deviceId?: string;
    notificationPermission?: NotificationPermission;
  }): Promise<void> {
    await this.#deviceTokenRepo.upsertToken(params);

    for (const waiter of Array.from(this.#waitersByUserId.get(params.userId) ?? [])) {
      this.#completeWaiter(waiter, true);
    }

    if (params.kind === DeviceTokenKind.InstallationId && params.deviceId !== undefined) {
      await this.#deviceTokenRepo.deleteTokensReplacedByInstallationId({
        userId: params.userId,
        deviceId: params.deviceId,
      });
    }
  }

  async hasRegisteredClient(params: { userId: string }): Promise<boolean> {
    return this.#trackRead(this.#deviceTokenRepo.hasAnyForUser(params.userId));
  }

  /**
   * Waits up to `timeoutMs` for the user to have at least one registered
   * device token, using a single absolute deadline that starts before the
   * initial read.
   *
   * Returns:
   *   - `true`  — a token exists or was registered during the wait
   *   - `false` — the deadline elapsed after a confirmed absent read
   *   - `null`  — `abortSignal` fired (client disconnected); the caller must
   *               hijack the reply rather than serialize a response
   *
   * Throws `AppClientPresenceInitialReadTimeout` when the deadline elapses
   * before the initial read settles, and `AppClientPresenceShuttingDown` when
   * shutdown releases an active waiter or the wait starts after release.
   */
  async waitForRegistration(params: {
    userId: string;
    timeoutMs: number;
    abortSignal: AbortSignal;
  }): Promise<boolean | null> {
    if (params.abortSignal.aborted) {
      return null;
    }

    // No read has happened yet on this call, so there is no absence to report.
    // Refuse instead: shutdown releases waiters before `app.close()`, and the
    // server answers requests throughout that window.
    if (this.#released) {
      throw new AppClientPresenceShuttingDown();
    }

    if (params.timeoutMs <= 0) {
      // No wait budget: degrade to an immediate read (no waiter, no deadline
      // race). The route always passes a positive timeout; this is a
      // defensive fallback only.
      return this.#trackRead(this.#deviceTokenRepo.hasAnyForUser(params.userId));
    }

    const deadline = Date.now() + params.timeoutMs;
    const initialRead = await this.#readUntilDeadline({
      userId: params.userId,
      deadline,
      abortSignal: params.abortSignal,
    });

    switch (initialRead.kind) {
      case OutcomeKind.Registered:
        if (initialRead.registered) {
          return true;
        }
        break;
      case OutcomeKind.Aborted:
        return null;
      case OutcomeKind.Deadline:
        throw new AppClientPresenceInitialReadTimeout();
      case OutcomeKind.Error:
        throw initialRead.error;
    }

    // Unlike the pre-read guard above, the initial read completed and returned
    // false, so this absence was verified against the database.
    if (this.#released) {
      return false;
    }

    if (params.abortSignal.aborted) {
      return null;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return false;
    }

    const waiter = this.#createWaiter({
      userId: params.userId,
      timeoutMs: remainingMs,
      abortSignal: params.abortSignal,
    });
    // A registration that committed between the initial false read and waiter
    // storage would never wake this waiter; the recheck observes it.
    const recheck = this.#trackRead(this.#deviceTokenRepo.hasAnyForUser(params.userId)).then<WaitOutcome, WaitOutcome>(
      (registered) => ({ kind: OutcomeKind.Registered, registered }),
      (error: unknown) => ({ kind: OutcomeKind.Error, error }),
    );
    const outcome = await Promise.race([
      waiter.promise.then<WaitOutcome>((registered) =>
        registered === null ? { kind: OutcomeKind.Aborted } : { kind: OutcomeKind.Registered, registered },
      ),
      recheck,
    ]);

    if (outcome.kind === OutcomeKind.Error) {
      this.#completeWaiter(waiter, null);
      throw outcome.error;
    }

    if (outcome.kind === OutcomeKind.Aborted) {
      return null;
    }

    if (outcome.registered) {
      this.#completeWaiter(waiter, true);
      return true;
    }

    return waiter.promise;
  }

  releaseWaiters(): void {
    if (this.#released) {
      return;
    }

    this.#released = true;
    for (const waiters of Array.from(this.#waitersByUserId.values())) {
      for (const waiter of Array.from(waiters)) {
        this.#failWaiter(waiter, new AppClientPresenceShuttingDown());
      }
    }
  }

  async drainReleasedReads(): Promise<void> {
    do {
      const snapshot = Array.from(this.#activeReads);
      if (snapshot.length === 0) {
        return;
      }

      await Promise.allSettled(snapshot);
    } while (this.#activeReads.size > 0);
  }

  async #readUntilDeadline(params: {
    userId: string;
    deadline: number;
    abortSignal: AbortSignal;
  }): Promise<ReadOutcome> {
    const remainingMs = Math.max(0, params.deadline - Date.now());
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;

    const repositoryRead = this.#trackRead(this.#deviceTokenRepo.hasAnyForUser(params.userId)).then<
      ReadOutcome,
      ReadOutcome
    >(
      (registered) => ({ kind: OutcomeKind.Registered, registered }),
      (error: unknown) => ({ kind: OutcomeKind.Error, error }),
    );
    const deadline = new Promise<ReadOutcome>((resolve) => {
      timeout = setTimeout(() => resolve({ kind: OutcomeKind.Deadline }), remainingMs);
      timeout.unref?.();
    });
    const abort = new Promise<ReadOutcome>((resolve) => {
      abortListener = () => resolve({ kind: OutcomeKind.Aborted });
      params.abortSignal.addEventListener("abort", abortListener, { once: true });
      if (params.abortSignal.aborted) {
        resolve({ kind: OutcomeKind.Aborted });
      }
    });

    try {
      return await Promise.race([repositoryRead, deadline, abort]);
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }

      if (abortListener) {
        params.abortSignal.removeEventListener("abort", abortListener);
      }
    }
  }

  #trackRead<T>(read: Promise<T>): Promise<T> {
    this.#activeReads.add(read);
    void read
      .catch(() => undefined)
      .finally(() => {
        this.#activeReads.delete(read);
      });
    return read;
  }

  #createWaiter(params: { userId: string; timeoutMs: number; abortSignal: AbortSignal }): RegistrationWaiter {
    let resolvePromise!: (registered: boolean | null) => void;
    let rejectPromise!: (error: unknown) => void;
    const promise = new Promise<boolean | null>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    // waiterRef breaks the forward reference: the abort listener and timeout
    // callback need the waiter object, but both are created before it can be
    // assembled. The ref is populated below before any event can fire.
    const waiterRef: { value?: RegistrationWaiter } = {};
    const abortListener = () => {
      if (waiterRef.value) {
        this.#completeWaiter(waiterRef.value, null);
      }
    };
    const timeout = setTimeout(() => {
      if (waiterRef.value) {
        this.#completeWaiter(waiterRef.value, false);
      }
    }, params.timeoutMs);
    timeout.unref?.();

    const waiter: RegistrationWaiter = {
      userId: params.userId,
      promise,
      resolve: resolvePromise,
      reject: rejectPromise,
      timeout,
      abortSignal: params.abortSignal,
      abortListener,
      settled: false,
    };
    waiterRef.value = waiter;

    params.abortSignal.addEventListener("abort", abortListener, { once: true });
    const waiters = this.#waitersByUserId.get(params.userId) ?? new Set<RegistrationWaiter>();
    waiters.add(waiter);
    this.#waitersByUserId.set(params.userId, waiters);

    if (params.abortSignal.aborted) {
      this.#completeWaiter(waiter, null);
    }

    return waiter;
  }

  #completeWaiter(waiter: RegistrationWaiter, registered: boolean | null): void {
    if (!this.#settleWaiter(waiter)) {
      return;
    }

    waiter.resolve(registered);
  }

  #failWaiter(waiter: RegistrationWaiter, error: unknown): void {
    if (!this.#settleWaiter(waiter)) {
      return;
    }

    waiter.reject(error);
  }

  /**
   * Single-settlement gate: clears the timer, removes the abort listener, and
   * removes the waiter from the per-user set. The flag makes settlement
   * idempotent when registration, recheck, timeout, abort, and shutdown race.
   */
  #settleWaiter(waiter: RegistrationWaiter): boolean {
    if (waiter.settled) {
      return false;
    }

    waiter.settled = true;
    clearTimeout(waiter.timeout);
    waiter.abortSignal.removeEventListener("abort", waiter.abortListener);
    const waiters = this.#waitersByUserId.get(waiter.userId);
    waiters?.delete(waiter);
    if (waiters?.size === 0) {
      this.#waitersByUserId.delete(waiter.userId);
    }

    return true;
  }
}

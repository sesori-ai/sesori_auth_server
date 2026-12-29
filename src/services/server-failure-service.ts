import { ApiError, safeErrorType } from "../lib/errors.js";
import { type BackgroundTask, type ServerFailureCount, ServerFailureErrorType } from "../models/server-failure.js";
import { todayUtcDateKey } from "../repositories/daily-usage-repo.js";
import type { ServerFailureRepository } from "../repositories/server-failure-repo.js";

const ERROR_TYPES: ReadonlyMap<string, ServerFailureErrorType> = new Map(
  Object.values(ServerFailureErrorType).map((errorType) => [errorType, errorType]),
);

/** Only our own typed errors are named; anything else, such as a provider's or driver's error, is `unknown`. */
export function toServerFailureErrorType(args: { error: unknown }): ServerFailureErrorType {
  if (!(args.error instanceof ApiError)) {
    return ServerFailureErrorType.Unknown;
  }

  return ERROR_TYPES.get(args.error.name) ?? ServerFailureErrorType.Unknown;
}

/** Counts the server's own failures. Never stores an account, address, message or anything else from the request. */
export class ServerFailureService {
  readonly #repo: ServerFailureRepository;
  readonly #pendingWrites = new Set<Promise<void>>();

  constructor(deps: { serverFailureRepo: ServerFailureRepository }) {
    this.#repo = deps.serverFailureRepo;
  }

  /** Fire and forget: the answer never waits for the write, and a failed write is only logged. */
  record(args: { route: string; status: number; errorType: ServerFailureErrorType }): void {
    const write = this.#repo
      .increment({ day: todayUtcDateKey(), ...args })
      .catch((error: unknown) => {
        console.error("[ServerFailures] write failed", { errorType: safeErrorType({ error }) });
      })
      .finally(() => this.#pendingWrites.delete(write));
    this.#pendingWrites.add(write);
  }

  /** Counts a failure the request's answer does not show, or that has no request. */
  recordBackground(args: { task: BackgroundTask; error: unknown }): void {
    this.record({ route: args.task, status: 500, errorType: toServerFailureErrorType({ error: args.error }) });
  }

  list(): Promise<ServerFailureCount[]> {
    return this.#repo.list();
  }

  /** Resolves once the writes in flight are done. Shutdown calls it after the last answer, before MongoDB closes. */
  async drain(): Promise<void> {
    await Promise.all(this.#pendingWrites);
  }
}

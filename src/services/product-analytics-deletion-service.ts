import { InternalServerError, NotFoundError } from "../lib/errors.js";
import type { ProductAnalyticsDeletionTargetStatus } from "../models/product-analytics-export.js";
import type { AccountDeletionKeys } from "../repositories/account-deletion-repo.js";
import type { ProductAnalyticsExportSuppressionWithKeys } from "./product-analytics-preference-service.js";
import { productAnalyticsDeletionRequestIdSchema } from "../types/product-analytics.js";

type ProductAnalyticsSuppressionService = {
  suppressExport(input: { userId: string; suppressedAt: Date }): Promise<ProductAnalyticsExportSuppressionWithKeys>;
};

type ProductAnalyticsDeletionTargetHandoffRepository = {
  handoff(input: {
    requestId: string;
    userKey: string;
    legacyFirebaseUserId: string;
    suppressedAt: Date;
  }): Promise<{ requestId: string; status: ProductAnalyticsDeletionTargetStatus }>;
};

type ProductAnalyticsEventDeletionRepository = {
  deleteForUserKey(input: { userKey: string }): Promise<void>;
};

type AccountDeletionKeyReader = {
  findStatisticsKeys(input: { requestId: string }): Promise<(AccountDeletionKeys & { requestedAt: Date }) | null>;
};

export type ProductAnalyticsDeletionHandoffResult = {
  requestId: string;
  status: ProductAnalyticsDeletionTargetStatus;
};

export class ProductAnalyticsDeletionService {
  readonly #preferenceService: ProductAnalyticsSuppressionService;
  readonly #deletionTargetRepo: ProductAnalyticsDeletionTargetHandoffRepository;
  readonly #eventRepo: ProductAnalyticsEventDeletionRepository;
  readonly #accountDeletionRepo: AccountDeletionKeyReader;
  readonly #clock: () => Date;

  constructor(deps: {
    preferenceService: ProductAnalyticsSuppressionService;
    deletionTargetRepo: ProductAnalyticsDeletionTargetHandoffRepository;
    eventRepo: ProductAnalyticsEventDeletionRepository;
    accountDeletionRepo: AccountDeletionKeyReader;
    clock?: () => Date;
  }) {
    this.#preferenceService = deps.preferenceService;
    this.#deletionTargetRepo = deps.deletionTargetRepo;
    this.#eventRepo = deps.eventRepo;
    this.#accountDeletionRepo = deps.accountDeletionRepo;
    this.#clock = deps.clock ?? (() => new Date());
  }

  async suppressAndHandoff(input: {
    userId: string;
    requestId: string;
  }): Promise<ProductAnalyticsDeletionHandoffResult> {
    if (!productAnalyticsDeletionRequestIdSchema.safeParse(input.requestId).success) {
      throw new InternalServerError({ debugMessage: "Invalid product analytics deletion handoff input" });
    }
    const requestedAt = this.#clock();
    if (Number.isNaN(requestedAt.getTime())) {
      throw new InternalServerError({ debugMessage: "Invalid product analytics deletion handoff time" });
    }

    // This order is load-bearing: commit the permanent source tombstone first,
    // then use its derived key to delete the account's stored desktop events and
    // for the idempotent restricted handoff. A failure in either leaves
    // suppression observable and safe to retry with requestId.
    const suppression = await this.#preferenceService.suppressExport({
      userId: input.userId,
      suppressedAt: requestedAt,
    });
    await this.#eventRepo.deleteForUserKey({ userKey: suppression.userKey });
    const target = await this.#deletionTargetRepo.handoff({
      requestId: input.requestId,
      userKey: suppression.userKey,
      legacyFirebaseUserId: suppression.legacyFirebaseUserId,
      suppressedAt: suppression.suppressedAt,
    });
    return { requestId: target.requestId, status: target.status };
  }

  /** For a deleted account: hands over the keys its deletion saved. Safe to repeat with the same request id. */
  async handoffDeletedAccount(input: { requestId: string }): Promise<ProductAnalyticsDeletionHandoffResult> {
    const saved = await this.#accountDeletionRepo.findStatisticsKeys(input);
    if (!saved) {
      throw new NotFoundError({ debugMessage: "Open account deletion not found" });
    }
    const target = await this.#deletionTargetRepo.handoff({
      requestId: input.requestId,
      userKey: saved.userKey,
      legacyFirebaseUserId: saved.legacyFirebaseUserId,
      suppressedAt: saved.requestedAt,
    });
    return { requestId: target.requestId, status: target.status };
  }
}

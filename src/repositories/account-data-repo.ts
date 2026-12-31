import { ObjectId, type Document, type Filter } from "mongodb";
import type { MongoDbAccessor } from "../db/mongo-db-accessor.js";
import { InternalServerError } from "../lib/errors.js";
import type { IssueReport, OptionalEmailSend } from "../models/documents.js";
import {
  ACCOUNT_DATA_RULES,
  AccountDataKey,
  AccountDataRuleKind,
  type AccountDataRule,
} from "../types/account-data.js";
import { productAnalyticsUserKeySchema } from "../types/product-analytics.js";
import { AuthDbCollection, MongoDbDatabase } from "../types/mongo.js";

/** What the copies of an account's documents outside the database are found by. */
export type AccountOutsideLinks = {
  issueReports: { reportId: string; githubIssueNumber: number | null }[];
  resendEmailIds: string[];
};

type AccountKeys = { userId: string; userKey: string };

const SIGN_IN_COLLECTIONS: readonly AuthDbCollection[] = [
  AuthDbCollection.OAuthAccounts,
  AuthDbCollection.PasswordAccounts,
];

/** Deletes an account's documents across all collections, as `ACCOUNT_DATA_RULES` says. */
export class AccountDataRepository {
  readonly #accessor: MongoDbAccessor;

  constructor(accessor: MongoDbAccessor) {
    this.#accessor = accessor;
  }

  async deleteSignIns(account: AccountKeys): Promise<void> {
    for (const collection of SIGN_IN_COLLECTIONS) {
      await this.#delete({ collection, account });
    }
  }

  async findOutsideLinks(args: { userId: string }): Promise<AccountOutsideLinks> {
    const filter = { userId: toObjectId(args.userId) };
    const [reports, sends] = await Promise.all([
      this.#accessor
        .getCollection<IssueReport>(MongoDbDatabase.Auth, AuthDbCollection.IssueReports)
        .find(filter, { projection: { githubIssueNumber: 1 } })
        .toArray(),
      this.#accessor
        .getCollection<OptionalEmailSend>(MongoDbDatabase.Auth, AuthDbCollection.OptionalEmailSends)
        .find(filter, { projection: { providerEmailId: 1 } })
        .toArray(),
    ]);
    return {
      issueReports: reports.map((report) => ({
        reportId: report._id.toHexString(),
        githubIssueNumber: report.githubIssueNumber,
      })),
      resendEmailIds: sends.flatMap((send) => (send.providerEmailId === undefined ? [] : [send.providerEmailId])),
    };
  }

  /** Deletes every document of the account, `users` last. Only the issue reports in `savedReportIds` go. */
  async deleteAll(args: { account: AccountKeys; savedReportIds: readonly string[] }): Promise<void> {
    for (const collection of Object.values(AuthDbCollection).sort(byDeletionOrder)) {
      await this.#delete({
        collection,
        account: args.account,
        // A report that arrived after its id was saved stays for the second clean-up, or its GitHub copy is lost.
        ...(collection === AuthDbCollection.IssueReports ? { onlyIds: args.savedReportIds } : {}),
      });
    }
  }

  async #delete(args: {
    collection: AuthDbCollection;
    account: AccountKeys;
    onlyIds?: readonly string[];
  }): Promise<void> {
    const rule: AccountDataRule = ACCOUNT_DATA_RULES[args.collection];
    if (rule.kind !== AccountDataRuleKind.Delete) {
      return;
    }

    const filter = accountFilter({ key: rule.key, account: args.account });
    await this.#accessor
      .getCollection<Document>(MongoDbDatabase.Auth, args.collection)
      .deleteMany(args.onlyIds ? { ...filter, _id: { $in: args.onlyIds.map(toObjectId) } } : filter);
  }
}

const DELETION_ORDER = Object.keys(ACCOUNT_DATA_RULES);

function byDeletionOrder(a: AuthDbCollection, b: AuthDbCollection): number {
  return DELETION_ORDER.indexOf(a) - DELETION_ORDER.indexOf(b);
}

/** The only source of filters. Throws on a malformed key, so no filter can match another account. */
function accountFilter(args: { key: AccountDataKey; account: AccountKeys }): Filter<Document> {
  switch (args.key) {
    case AccountDataKey.Id:
      return { _id: toObjectId(args.account.userId) };
    case AccountDataKey.UserId:
      return { userId: toObjectId(args.account.userId) };
    case AccountDataKey.UserKey:
      if (!productAnalyticsUserKeySchema.safeParse(args.account.userKey).success) {
        throw new InternalServerError({ debugMessage: "Invalid account deletion user key" });
      }
      return { userKey: args.account.userKey };
  }
}

function toObjectId(id: string): ObjectId {
  if (!/^[a-f0-9]{24}$/i.test(id)) {
    throw new InternalServerError({ debugMessage: "Invalid account deletion id" });
  }
  return new ObjectId(id);
}

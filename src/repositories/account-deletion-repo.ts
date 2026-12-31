import { randomBytes } from "node:crypto";
import { type Collection, MongoServerError, ObjectId } from "mongodb";
import type { MongoDbAccessor } from "../db/mongo-db-accessor.js";
import { InternalServerError } from "../lib/errors.js";
import {
  AccountDeletionPart,
  AccountDeletionStage,
  type OpenAccountDeletionsReply,
} from "../models/account-deletion.js";
import type { AccountDeletion } from "../models/documents.js";
import { AuthDbCollection, MongoDbDatabase } from "../types/mongo.js";
import type { AccountOutsideLinks } from "./account-data-repo.js";

const DUPLICATE_KEY_ERROR_CODE = 11000;
const DAY_MS = 24 * 60 * 60 * 1000;
// A released lease: any worker may take the record.
const RELEASED_LEASE = new Date(0);

export type AccountDeletionKeys = { userKey: string; legacyFirebaseUserId: string };

/** A recorded deletion the server still has work on. */
export type AccountDeletionWork = {
  id: ObjectId;
  stage: AccountDeletionStage;
  userId: string;
  userKey: string;
};

/** What an operator needs to finish the parts outside the database. Never the account id. */
export type OpenAccountDeletion = {
  requestId: string;
  stage: AccountDeletionStage;
  requestedAt: Date;
  githubCopiesDeletedAt: Date | null;
  statisticsDeletedAt: Date | null;
  issueReports: AccountOutsideLinks["issueReports"];
  resendEmailIds: string[];
};

export class AccountDeletionRepository {
  readonly #collection: Collection<AccountDeletion>;

  constructor(accessor: MongoDbAccessor) {
    this.#collection = accessor.getCollection<AccountDeletion>(MongoDbDatabase.Auth, AuthDbCollection.AccountDeletions);
  }

  /** Records the deletion with its lease taken. Returns null when this account's deletion is recorded already. */
  async insertLeased(args: {
    userId: string;
    keys: AccountDeletionKeys;
    now: Date;
    leaseUntil: Date;
  }): Promise<AccountDeletionWork | null> {
    const document: AccountDeletion = {
      _id: new ObjectId(),
      requestId: `delete-${randomBytes(12).toString("hex")}`,
      stage: AccountDeletionStage.Delete,
      dueAt: args.now,
      claimedUntil: args.leaseUntil,
      requestedAt: args.now,
      githubCopiesDeletedAt: null,
      statisticsDeletedAt: null,
      closedAt: null,
      userId: new ObjectId(args.userId),
      userKey: args.keys.userKey,
      legacyFirebaseUserId: args.keys.legacyFirebaseUserId,
      issueReports: [],
      resendEmailIds: [],
    };
    try {
      await this.#collection.insertOne(document, { writeConcern: { w: "majority" } });
    } catch (error) {
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY_ERROR_CODE) {
        return null;
      }
      throw error;
    }
    return toWork(document);
  }

  async isRecorded(args: { userId: string }): Promise<boolean> {
    return (await this.#collection.countDocuments({ userId: new ObjectId(args.userId) }, { limit: 1 })) > 0;
  }

  /** Atomically takes the longest-waiting record that is due and not worked on. */
  async claimNextDue(args: { now: Date; leaseUntil: Date }): Promise<AccountDeletionWork | null> {
    const document = await this.#collection.findOneAndUpdate(
      {
        stage: { $in: [AccountDeletionStage.Delete, AccountDeletionStage.CleanUp] },
        dueAt: { $lte: args.now },
        claimedUntil: { $lt: args.now },
      },
      { $set: { claimedUntil: args.leaseUntil } },
      { sort: { dueAt: 1 }, returnDocument: "after" },
    );
    return document ? toWork(document) : null;
  }

  /** Only ever adds, so repeating a step can't lose a link saved before. */
  async addOutsideLinks(args: { id: ObjectId; links: AccountOutsideLinks }): Promise<void> {
    await this.#collection.updateOne(
      { _id: args.id },
      {
        $addToSet: {
          issueReports: { $each: args.links.issueReports },
          resendEmailIds: { $each: args.links.resendEmailIds },
        },
      },
      { writeConcern: { w: "majority" } },
    );
  }

  async scheduleCleanUp(args: { id: ObjectId; dueAt: Date }): Promise<void> {
    await this.#collection.updateOne(
      { _id: args.id, stage: AccountDeletionStage.Delete },
      { $set: { stage: AccountDeletionStage.CleanUp, dueAt: args.dueAt, claimedUntil: RELEASED_LEASE } },
    );
  }

  async finishDatabase(args: { id: ObjectId; at: Date }): Promise<void> {
    await this.#collection.updateOne(
      { _id: args.id, stage: AccountDeletionStage.CleanUp },
      { $set: { stage: AccountDeletionStage.DatabaseDone, claimedUntil: RELEASED_LEASE } },
    );
    // Without reports there are no GitHub copies to delete.
    await this.#collection.updateOne(
      { _id: args.id, issueReports: { $size: 0 }, githubCopiesDeletedAt: null },
      { $set: { githubCopiesDeletedAt: args.at } },
    );
  }

  /**
   * Marks a part outside the database as done. Refused (false) until the second clean-up is through: it can still add
   * a report. With the last part done the record drops the account id and every key.
   */
  async finishPart(args: { requestId: string; part: AccountDeletionPart; at: Date }): Promise<boolean> {
    const field = doneField({ part: args.part });
    const marked = await this.#collection.updateOne(
      { requestId: args.requestId, stage: AccountDeletionStage.DatabaseDone },
      [{ $set: { [field]: { $ifNull: [`$${field}`, args.at] } } }],
    );
    if (marked.matchedCount === 0) {
      return false;
    }
    await this.#collection.updateOne(
      {
        requestId: args.requestId,
        closedAt: null,
        githubCopiesDeletedAt: { $ne: null },
        statisticsDeletedAt: { $ne: null },
      },
      {
        $set: { closedAt: args.at },
        $unset: { userId: "", userKey: "", legacyFirebaseUserId: "", issueReports: "", resendEmailIds: "" },
      },
    );
    return true;
  }

  async listOpen(): Promise<OpenAccountDeletion[]> {
    const documents = await this.#collection.find({ closedAt: null }).sort({ requestedAt: 1 }).toArray();
    return documents.map((document) => ({
      requestId: document.requestId,
      stage: document.stage,
      requestedAt: document.requestedAt,
      githubCopiesDeletedAt: document.githubCopiesDeletedAt,
      statisticsDeletedAt: document.statisticsDeletedAt,
      issueReports: document.issueReports ?? [],
      resendEmailIds: document.resendEmailIds ?? [],
    }));
  }

  /** The saved statistics keys of an open request, for the warehouse. */
  async findStatisticsKeys(args: { requestId: string }): Promise<(AccountDeletionKeys & { requestedAt: Date }) | null> {
    const document = await this.#collection.findOne({ requestId: args.requestId });
    if (!document?.userKey || !document.legacyFirebaseUserId) {
      return null;
    }
    return {
      userKey: document.userKey,
      legacyFirebaseUserId: document.legacyFirebaseUserId,
      requestedAt: document.requestedAt,
    };
  }

  async countOpen(args: { now: Date }): Promise<OpenAccountDeletionsReply> {
    const open = await this.listOpen();
    const oldest = open[0];
    return {
      open: open.length,
      database: open.filter((request) => request.stage !== AccountDeletionStage.DatabaseDone).length,
      githubCopies: open.filter((request) => request.githubCopiesDeletedAt === null).length,
      statistics: open.filter((request) => request.statisticsDeletedAt === null).length,
      oldestOpenDays: oldest ? Math.floor((args.now.getTime() - oldest.requestedAt.getTime()) / DAY_MS) : null,
    };
  }
}

function doneField(args: { part: AccountDeletionPart }): "githubCopiesDeletedAt" | "statisticsDeletedAt" {
  switch (args.part) {
    case AccountDeletionPart.GithubCopies:
      return "githubCopiesDeletedAt";
    case AccountDeletionPart.Statistics:
      return "statisticsDeletedAt";
  }
}

function toWork(document: AccountDeletion): AccountDeletionWork {
  if (!document.userId || !document.userKey) {
    throw new InternalServerError({ debugMessage: "Open account deletion without its account" });
  }
  return {
    id: document._id,
    stage: document.stage,
    userId: document.userId.toHexString(),
    userKey: document.userKey,
  };
}

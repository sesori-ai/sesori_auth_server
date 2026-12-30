import { Collection, MongoServerError, ObjectId } from "mongodb";
import { MongoDbAccessor } from "../db/mongo-db-accessor.js";
import { InternalServerError } from "../lib/errors.js";
import type { IssueReport } from "../models/documents.js";
import type { MirroredIssueReport, SubmitIssueReportBody } from "../models/issue-report.js";
import { MongoDbDatabase, AuthDbCollection } from "../types/mongo.js";

const DUPLICATE_KEY_ERROR_CODE = 11000;
// A released lease: any sweep may take the report.
const RELEASED_LEASE = new Date(0);

// What a mirror attempt needs: the report id and the submitted fields. Never the account or a typed address.
export type MirrorableIssueReport = { id: string; report: MirroredIssueReport };

export class IssueReportRepository {
  readonly #collection: Collection<IssueReport>;

  constructor(accessor: MongoDbAccessor) {
    this.#collection = accessor.getCollection<IssueReport>(MongoDbDatabase.Auth, AuthDbCollection.IssueReports);
  }

  /**
   * Inserts the report holding the mirror lease until `leaseUntil`. Returns
   * null when this account already sent the same `submissionId`.
   */
  async insertLeased(args: {
    userId: string;
    report: SubmitIssueReportBody;
    now: Date;
    leaseUntil: Date;
  }): Promise<MirrorableIssueReport | null> {
    if (!ObjectId.isValid(args.userId)) {
      throw new InternalServerError({ debugMessage: "Invalid issue report userId" });
    }

    const { contactEmail, ...report } = args.report;
    const { versions, excerpt, ...rest } = report;
    const document: IssueReport = {
      _id: new ObjectId(),
      userId: new ObjectId(args.userId),
      ...rest,
      ...(contactEmail === undefined || !report.contactAllowed ? {} : { contactEmail }),
      ...(versions === undefined ? {} : { versions }),
      ...(excerpt === undefined ? {} : { excerpt }),
      createdAt: args.now,
      githubIssueNumber: null,
      mirrorClaimedUntil: args.leaseUntil,
    };
    try {
      await this.#collection.insertOne(document);
    } catch (error) {
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY_ERROR_CODE) {
        return null;
      }

      throw error;
    }

    return { id: document._id.toHexString(), report };
  }

  /** Atomically takes the oldest unmirrored report whose lease has expired. */
  async claimNextUnmirrored(args: { now: Date; leaseUntil: Date }): Promise<MirrorableIssueReport | null> {
    const document = await this.#collection.findOneAndUpdate(
      { githubIssueNumber: null, mirrorClaimedUntil: { $lt: args.now } },
      { $set: { mirrorClaimedUntil: args.leaseUntil } },
      { sort: { createdAt: 1 }, returnDocument: "after" },
    );
    if (!document) {
      return null;
    }

    const { submissionId, title, description, source, platform, contactAllowed, versions, excerpt } = document;
    return {
      id: document._id.toHexString(),
      report: {
        submissionId,
        title,
        description,
        source,
        platform,
        contactAllowed,
        ...(versions === undefined ? {} : { versions }),
        ...(excerpt === undefined ? {} : { excerpt }),
      },
    };
  }

  async markMirrored(args: { id: string; githubIssueNumber: number }): Promise<void> {
    await this.#collection.updateOne(
      { _id: new ObjectId(args.id) },
      { $set: { githubIssueNumber: args.githubIssueNumber } },
    );
  }

  async releaseLease(args: { id: string }): Promise<void> {
    await this.#collection.updateOne({ _id: new ObjectId(args.id) }, { $set: { mirrorClaimedUntil: RELEASED_LEASE } });
  }
}

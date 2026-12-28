import { randomUUID } from "node:crypto";
import type { Collection } from "mongodb";
import type { MongoDbAccessor } from "../db/mongo-db-accessor.js";
import type { ServerFailure } from "../models/documents.js";
import type { ServerFailureCount } from "../models/server-failure.js";
import { AuthDbCollection, MongoDbDatabase } from "../types/mongo.js";

export class ServerFailureRepository {
  readonly #collection: Collection<ServerFailure>;

  constructor(accessor: MongoDbAccessor) {
    this.#collection = accessor.getCollection<ServerFailure>(MongoDbDatabase.Auth, AuthDbCollection.ServerFailures);
  }

  async increment(failure: Omit<ServerFailureCount, "count">): Promise<void> {
    const { day, route, status, errorType } = failure;
    await this.#collection.updateOne(
      { day: new Date(day), route, status, errorType },
      // A random id, because an ObjectId would also store the time of the first failure.
      { $inc: { count: 1 }, $setOnInsert: { _id: randomUUID() } },
      { upsert: true },
    );
  }

  /** Every stored count, newest day first. */
  async list(): Promise<ServerFailureCount[]> {
    const failures = await this.#collection.find().sort({ day: -1 }).toArray();
    return failures.map(({ day, route, status, errorType, count }) => ({
      day: day.toISOString().slice(0, 10),
      route,
      status,
      errorType,
      count,
    }));
  }
}

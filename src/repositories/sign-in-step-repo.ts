import { randomUUID } from "node:crypto";
import type { Collection } from "mongodb";
import type { MongoDbAccessor } from "../db/mongo-db-accessor.js";
import type { SignInStepDocument } from "../models/documents.js";
import type { SignInStepCount } from "../models/sign-in-step.js";
import { AuthDbCollection, MongoDbDatabase } from "../types/mongo.js";

export class SignInStepRepository {
  readonly #collection: Collection<SignInStepDocument>;

  constructor(accessor: MongoDbAccessor) {
    this.#collection = accessor.getCollection<SignInStepDocument>(MongoDbDatabase.Auth, AuthDbCollection.SignInSteps);
  }

  async increment(args: Omit<SignInStepCount, "count">): Promise<void> {
    const { day, step, provider, origin, account } = args;
    await this.#collection.updateOne(
      { day: new Date(day), step, provider, origin, account },
      // A random id, because an ObjectId would also store the time of the first sign-in.
      { $inc: { count: 1 }, $setOnInsert: { _id: randomUUID() } },
      { upsert: true },
    );
  }

  /** Every stored count, newest day first. */
  async list(): Promise<SignInStepCount[]> {
    const steps = await this.#collection.find().sort({ day: -1 }).toArray();
    return steps.map(({ day, step, provider, origin, account, count }) => ({
      day: day.toISOString().slice(0, 10),
      step,
      provider,
      origin,
      account,
      count,
    }));
  }
}

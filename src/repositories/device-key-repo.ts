import { Collection, ObjectId } from "mongodb";
import type { MongoDbAccessor } from "../db/mongo-db-accessor.js";
import { InternalServerError } from "../lib/errors.js";
import type { DeviceKey } from "../models/documents.js";
import { MongoDbDatabase, AuthDbCollection } from "../types/mongo.js";

export class DeviceKeyRepository {
  readonly #collection: Collection<DeviceKey>;

  constructor(accessor: MongoDbAccessor) {
    this.#collection = accessor.getCollection<DeviceKey>(MongoDbDatabase.Auth, AuthDbCollection.DeviceKeys);
  }

  // Idempotent per { userId, publicKey }: a repeat keeps the first createdAt.
  async enroll(args: { userId: string; publicKey: string }): Promise<DeviceKey> {
    if (!ObjectId.isValid(args.userId)) {
      throw new InternalServerError({ debugMessage: "Invalid device key userId" });
    }

    const userId = new ObjectId(args.userId);
    const enrolled = await this.#collection.findOneAndUpdate(
      { userId, publicKey: args.publicKey },
      { $setOnInsert: { _id: new ObjectId(), userId, publicKey: args.publicKey, createdAt: new Date() } },
      { upsert: true, returnDocument: "after" },
    );
    if (!enrolled) {
      throw new InternalServerError({ debugMessage: "Device key upsert returned no document" });
    }
    return enrolled;
  }

  async delete(args: { userId: string; publicKey: string }): Promise<void> {
    if (!ObjectId.isValid(args.userId)) {
      return;
    }

    await this.#collection.deleteOne({ userId: new ObjectId(args.userId), publicKey: args.publicKey });
  }

  async findByUserId(args: { userId: string }): Promise<DeviceKey[]> {
    if (!ObjectId.isValid(args.userId)) {
      return [];
    }

    return this.#collection
      .find({ userId: new ObjectId(args.userId) })
      .sort({ createdAt: 1 })
      .toArray();
  }
}

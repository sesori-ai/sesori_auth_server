import { isDeepStrictEqual } from "node:util";
import {
  Collection,
  Db,
  MongoServerError,
  type Document,
  type IndexSpecification,
  type CreateIndexesOptions,
} from "mongodb";
import { MongoDbDatabase, AuthDbCollection } from "../types/mongo.js";
import { MongoDbConnector } from "./mongo-db-connector.js";

export type IndexDefinition = {
  spec: IndexSpecification;
  options?: CreateIndexesOptions;
};

type DatabaseConfig<C extends string> = {
  collections: Record<C, IndexDefinition[]>;
};

const DATABASE_CONFIG: Record<MongoDbDatabase, DatabaseConfig<string>> = {
  [MongoDbDatabase.Auth]: {
    collections: {
      [AuthDbCollection.Users]: [],
      [AuthDbCollection.OAuthAccounts]: [
        { spec: { provider: 1, providerUserId: 1 }, options: { unique: true } },
        { spec: { userId: 1 } },
      ],
      [AuthDbCollection.PasswordAccounts]: [
        { spec: { email: 1 }, options: { unique: true } },
        { spec: { userId: 1 }, options: { unique: true } },
      ],
      [AuthDbCollection.GlossaryEntries]: [
        {
          spec: {
            userId: 1,
            "scope.projectKey": 1,
            "scope.type": 1,
            "scope.bridgeId": 1,
          },
          options: { unique: true },
        },
        { spec: { userId: 1, "scope.type": 1, "scope.bridgeId": 1 } },
      ],
      [AuthDbCollection.DailyUsage]: [{ spec: { userId: 1, date: 1 }, options: { unique: true } }],
      [AuthDbCollection.DeviceTokens]: [
        { spec: { token: 1 }, options: { unique: true } },
        { spec: { userId: 1, createdAt: 1 } },
      ],
      [AuthDbCollection.Bridges]: [
        { spec: { bridgeId: 1 }, options: { unique: true } },
        // Covers the hot /auth/me path: findByUserId and revokeAllForUser
        // filter on { userId, revokedAt: null }. No query filters on status.
        { spec: { userId: 1, revokedAt: 1 } },
        { spec: { userId: 1, addedAt: 1 } },
        // Reinstall matching by host key. Deliberately not unique: cloned
        // machine images can share a key, and a unique index would make the
        // second clone fail to register instead of reusing the entry.
        {
          spec: { userId: 1, hostKey: 1 },
          options: { partialFilterExpression: { hostKey: { $exists: true } } },
        },
      ],
      // One row per enrolled key. Makes enrollment idempotent and serves the
      // per-user listing and delete.
      [AuthDbCollection.DeviceKeys]: [{ spec: { userId: 1, publicKey: 1 }, options: { unique: true } }],
      [AuthDbCollection.ActivationStates]: [
        { spec: { userId: 1 }, options: { unique: true } },
        // Reminder sweeps filter on stage-completion and sent-marker equality,
        // then range on the baseline. Keep equality fields before the range;
        // the two bridge reminders need separate indexes for their sent markers.
        // See .plans/activation-reminders/CONSIDERATIONS.md, "Index Design".
        { spec: { bridgeSetupAt: 1, bridgeReminder1SentAt: 1, bridgeReminderBaseAt: 1 } },
        { spec: { bridgeSetupAt: 1, bridgeReminder2SentAt: 1, bridgeReminderBaseAt: 1 } },
        { spec: { firstSessionAt: 1, sessionReminderSentAt: 1, sessionReminderBaseAt: 1 } },
      ],
      // One settings document per (user, device): the unique compound key both
      // enforces that invariant and serves the sole read path (findByUserAndDevice).
      [AuthDbCollection.SettingsConfiguration]: [{ spec: { userId: 1, deviceId: 1 }, options: { unique: true } }],
      [AuthDbCollection.OptionalEmailPreferences]: [{ spec: { userId: 1 }, options: { unique: true } }],
      [AuthDbCollection.OptionalEmailWebhookEvents]: [{ spec: { eventId: 1 }, options: { unique: true } }],
      [AuthDbCollection.OptionalEmailSends]: [
        { spec: { sendKey: 1 }, options: { unique: true } },
        { spec: { providerEmailId: 1 }, options: { unique: true, sparse: true } },
      ],
      [AuthDbCollection.OptionalEmailDailyQuota]: [],
      // Operators read feedback newest first.
      [AuthDbCollection.Feedback]: [{ spec: { createdAt: -1 } }],
      [AuthDbCollection.IssueReports]: [
        // A resend of the same report is a duplicate, never a second document or issue.
        { spec: { userId: 1, submissionId: 1 }, options: { unique: true } },
        // The startup sweep: unmirrored reports (`githubIssueNumber: null`) with an expired lease.
        { spec: { githubIssueNumber: 1, mirrorClaimedUntil: 1 } },
        // Reports are deleted 180 days after creation, as the privacy policy states.
        { spec: { createdAt: 1 }, options: { expireAfterSeconds: 180 * 24 * 60 * 60 } },
      ],
      [AuthDbCollection.ProductAnalyticsEvents]: [
        // Makes a retry idempotent. The userKey prefix also serves the privacy deleteMany.
        { spec: { userKey: 1, eventName: 1, occurredAtMicros: 1 }, options: { unique: true } },
        // Nine days, kept short because this is personal data in an operational
        // database. It also serves the export's date-range scan, and must exceed
        // the export's 7 day window by more than a run's time of day, or the
        // export would replace its oldest partition with a partial copy.
        { spec: { receivedAt: 1 }, options: { expireAfterSeconds: 777_600 } },
      ],
    },
  } satisfies DatabaseConfig<AuthDbCollection>,
};

export function indexKeyMatches(a: IndexSpecification, b: IndexSpecification): boolean {
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const keysA = Object.keys(aRec);
  const keysB = Object.keys(bRec);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k, i) => k === keysB[i] && aRec[k] === bRec[k]);
}

export function indexMatchesDesired(existing: Record<string, unknown>, desired: IndexDefinition): boolean {
  if (!indexKeyMatches(existing.key as IndexSpecification, desired.spec)) return false;

  const desiredOpts = desired.options ?? {};
  const relevantKeys = new Set(["unique", ...Object.keys(desiredOpts)]);

  for (const key of relevantKeys) {
    const desiredValue = desiredOpts[key as keyof CreateIndexesOptions] ?? false;
    const existingValue = existing[key] ?? false;
    // Deep comparison so object options such as partialFilterExpression match.
    if (!isDeepStrictEqual(desiredValue, existingValue)) return false;
  }

  return true;
}

function exactGlossaryIndexMatches(existing: Record<string, unknown>, desired: IndexDefinition): boolean {
  const standardKeys = new Set(["v", "key", "name", "ns", "unique", "collation"]);
  const collation = existing.collation as { locale?: unknown } | undefined;
  return (
    indexMatchesDesired(existing, desired) &&
    existing.v === 2 &&
    (collation === undefined || collation.locale === "simple") &&
    Object.keys(existing).every((key) => standardKeys.has(key))
  );
}

async function normalizeEmptyGlossaryIndexes(args: {
  collection: Collection;
  desiredIndexes: IndexDefinition[];
}): Promise<void> {
  const collectionCollation = (await args.collection.options()).collation;
  if (collectionCollation && collectionCollation.locale !== "simple") {
    throw new Error("Glossary schema reset refused: the collection has non-simple default collation");
  }

  const existingIndexes = await args.collection.indexes();
  const unexpectedIndexes = existingIndexes.filter(
    (index) =>
      index.name !== "_id_" && !args.desiredIndexes.some((desired) => exactGlossaryIndexMatches(index, desired)),
  );
  const allDesiredIndexesExist = args.desiredIndexes.every((desired) =>
    existingIndexes.some((index) => exactGlossaryIndexMatches(index, desired)),
  );
  if (allDesiredIndexesExist && unexpectedIndexes.length === 0) {
    return;
  }

  const existingDocument = await args.collection.findOne({}, { projection: { _id: 1 } });
  if (existingDocument) {
    throw new Error("Glossary schema reset refused: purge the collection before changing its schema");
  }

  for (const index of unexpectedIndexes) {
    if (!index.name) {
      throw new Error("Glossary schema reset refused: an unexpected index has no name");
    }
    await args.collection.dropIndex(index.name);
  }
}

export class MongoDbAccessor {
  readonly #connector: MongoDbConnector;

  constructor(connector: MongoDbConnector) {
    this.#connector = connector;
  }

  getDb(name: MongoDbDatabase): Db {
    return this.#connector.getDb(name);
  }

  getCollection<T extends Document>(database: MongoDbDatabase, collection: string): Collection<T> {
    return this.getDb(database).collection(collection);
  }

  async ensureIndexes(): Promise<void> {
    for (const dbName of Object.values(MongoDbDatabase)) {
      const dbConfig = DATABASE_CONFIG[dbName];
      const db = this.getDb(dbName);

      const existingCollections = new Set((await db.listCollections().toArray()).map((c) => c.name));

      for (const [collectionName, indexes] of Object.entries(dbConfig.collections)) {
        if (!existingCollections.has(collectionName)) {
          await db.createCollection(collectionName);
        }

        const collection = db.collection(collectionName);
        if (dbName === MongoDbDatabase.Auth && collectionName === AuthDbCollection.GlossaryEntries) {
          await normalizeEmptyGlossaryIndexes({ collection, desiredIndexes: indexes });
        }
        const existingIndexes = await collection.indexes();

        for (const desired of indexes) {
          const alreadyExists = existingIndexes.some((idx) => indexMatchesDesired(idx, desired));
          if (alreadyExists) continue;

          try {
            await collection.createIndex(desired.spec, desired.options ?? {});
          } catch (error) {
            if (error instanceof MongoServerError && error.code === 86) {
              const specKeys = Object.keys(desired.spec).join(",");
              console.warn(
                `Index conflict on ${collectionName} (${specKeys}): existing index differs from desired config. Manual cleanup may be required.`,
              );
              continue;
            }
            throw error;
          }
        }

        // The compound lookup index supersedes PR1's user-only token index.
        // Drop the old index only after confirming its replacement exists.
        if (dbName === MongoDbDatabase.Auth && collectionName === AuthDbCollection.DeviceTokens) {
          const currentIndexes = await collection.indexes();
          const replacementExists = currentIndexes.some((index) =>
            indexMatchesDesired(index, { spec: { userId: 1, createdAt: 1 } }),
          );
          const superseded = currentIndexes.find((index) =>
            indexKeyMatches(index.key as IndexSpecification, { userId: 1 }),
          );
          if (replacementExists && superseded?.name) {
            await collection.dropIndex(superseded.name);
          }
        }
      }
    }
  }
}

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ObjectId, type Document } from "mongodb";
import type { MongoDbAccessor } from "../../src/db/mongo-db-accessor.js";
import { productAnalyticsUserKeyFor } from "../../src/lib/product-analytics-user-key.js";
import { AccountDeletionPart, AccountDeletionStage } from "../../src/models/account-deletion.js";
import { type AccountDeletion, accountDeletionSchema } from "../../src/models/documents.js";
import { AccountDataRepository } from "../../src/repositories/account-data-repo.js";
import { AccountDeletionRepository } from "../../src/repositories/account-deletion-repo.js";
import { UserRepository } from "../../src/repositories/user-repo.js";
import { runAccountDeletions } from "../../src/scripts/account-deletions.js";
import { AccountDeletionService } from "../../src/services/account-deletion-service.js";
import { RelayConnectionService } from "../../src/services/relay-connection-service.js";
import { ACCOUNT_DATA_RULES, AccountDataKey, AccountDataRuleKind } from "../../src/types/account-data.js";
import { AuthDbCollection, MongoDbDatabase } from "../../src/types/mongo.js";
import { FakeRelay } from "../helpers/fake-relay.js";
import { createTestApp, type TestContext, testProductAnalyticsPseudonymizationKey } from "../helpers/setup.js";

const MINUTE_MS = 60_000;
const COLLECTIONS = Object.values(AuthDbCollection);

function userKeyOf(args: { userId: string }): string {
  return productAnalyticsUserKeyFor({ ...args, pseudonymizationKey: testProductAnalyticsPseudonymizationKey });
}

/** Fails its next call for one collection, as if the database went away at that step. */
class FailingAccessor {
  failOn: AuthDbCollection | null = null;
  readonly deletedFrom: AuthDbCollection[] = [];

  constructor(readonly inner: MongoDbAccessor) {}

  asAccessor(): MongoDbAccessor {
    return {
      getCollection: (database: MongoDbDatabase, name: AuthDbCollection) => {
        const collection = this.inner.getCollection<Document>(database, name);
        return {
          find: collection.find.bind(collection),
          deleteMany: async (filter: Document) => {
            if (this.failOn === name) {
              throw new TypeError("database went away");
            }
            this.deletedFrom.push(name);
            return collection.deleteMany(filter);
          },
        };
      },
    } as unknown as MongoDbAccessor;
  }
}

describe("AccountDeletionService", () => {
  let ctx: TestContext;
  let accessor: FailingAccessor;
  let relay: FakeRelay;
  let relayConnectionService: RelayConnectionService;
  let repo: AccountDeletionRepository;
  let service: AccountDeletionService;
  let failures: unknown[];
  let now: Date;

  beforeEach(async () => {
    ctx = await createTestApp();
    accessor = new FailingAccessor(ctx.dbAccessor);
    relay = new FakeRelay();
    relayConnectionService = new RelayConnectionService({ relay, onCallFailed: () => undefined, retryDelaysMs: [] });
    repo = new AccountDeletionRepository(ctx.dbAccessor);
    failures = [];
    now = new Date("2026-12-31T12:00:00.000Z");
    service = new AccountDeletionService({
      deletionRepo: repo,
      dataRepo: new AccountDataRepository(accessor.asAccessor()),
      userRepo: new UserRepository(ctx.dbAccessor),
      relayConnectionService,
      pseudonymizationKey: testProductAnalyticsPseudonymizationKey,
      onPassFailed: ({ error }) => failures.push(error),
      clock: () => now,
    });
  });

  afterEach(async () => {
    mock.restoreAll();
    await service.dispose();
    await relayConnectionService.dispose();
    await ctx.cleanup();
  });

  const collection = (name: AuthDbCollection) => ctx.dbAccessor.getCollection<Document>(MongoDbDatabase.Auth, name);

  /** One more document of the account in every collection that holds account data. */
  async function fill(args: { userId: string }): Promise<void> {
    const userId = new ObjectId(args.userId);
    for (const name of COLLECTIONS) {
      const rule = ACCOUNT_DATA_RULES[name];
      if (rule.kind !== AccountDataRuleKind.Delete || rule.key === AccountDataKey.Id) {
        continue;
      }
      if (await collection(name).findOne({ userId })) {
        continue;
      }
      // Every field with a unique index, so two accounts can be filled.
      const unique = new ObjectId().toHexString();
      await collection(name).insertOne({
        ...(rule.key === AccountDataKey.UserKey ? { userKey: userKeyOf(args) } : { userId }),
        bridgeId: unique,
        eventId: unique,
        token: unique,
        deviceId: unique,
        email: unique,
        provider: unique,
        providerUserId: unique,
        submissionId: unique,
        providerEmailId: `email-${unique}`,
        sendKey: unique,
        publicKey: unique,
        githubIssueNumber: 12,
        createdAt: new Date(),
        receivedAt: new Date(),
      });
    }
  }

  async function countOf(args: { userId: string }): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const name of COLLECTIONS) {
      const rule = ACCOUNT_DATA_RULES[name];
      if (rule.kind !== AccountDataRuleKind.Delete) {
        continue;
      }
      const value = rule.key === AccountDataKey.UserKey ? userKeyOf(args) : new ObjectId(args.userId);
      const count = await collection(name).countDocuments({ [rule.key]: value });
      if (count > 0) {
        counts[name] = count;
      }
    }
    return counts;
  }

  async function record(): Promise<AccountDeletion> {
    const [document, ...others] = await collection(AuthDbCollection.AccountDeletions).find().toArray();
    assert.equal(others.length, 0);
    return accountDeletionSchema.strict().parse(document);
  }

  it("has a rule for every collection, and every collection of the database", async () => {
    assert.deepEqual(Object.keys(ACCOUNT_DATA_RULES).sort(), [...COLLECTIONS].sort());
    const existing = await ctx.dbAccessor.getDb(MongoDbDatabase.Auth).listCollections().toArray();
    assert.deepEqual(existing.map(({ name }) => name).sort(), [...COLLECTIONS].sort());
  });

  it("deletes everything of the account, the sign-ins first and the account last, and nothing of another", async () => {
    const user = await ctx.createUser();
    const other = await ctx.createUser();
    await fill(user);
    await fill(other);
    const before = await countOf(other);
    assert.equal(Object.keys(before).length, 14);

    await service.deleteAccount({ userId: user.userId });

    assert.deepEqual(await countOf(user), {});
    assert.deepEqual(await countOf(other), before);
    assert.deepEqual(accessor.deletedFrom.slice(0, 2), [
      AuthDbCollection.OAuthAccounts,
      AuthDbCollection.PasswordAccounts,
    ]);
    assert.equal(accessor.deletedFrom.at(-1), AuthDbCollection.Users);
    assert.deepEqual(
      relay.accountCalls.map(({ userId }) => userId),
      [user.userId],
    );
    const saved = await record();
    assert.equal(saved.userKey, userKeyOf(user));
    assert.deepEqual(
      saved.issueReports?.map(({ githubIssueNumber }) => githubIssueNumber),
      [12],
    );
    assert.equal(saved.resendEmailIds?.length, 1);
    assert.equal(saved.dueAt.toISOString(), "2026-12-31T12:20:00.000Z");
    assert.deepEqual(failures, []);
  });

  it("refuses the refresh token afterwards", async () => {
    const user = await ctx.createUser();

    await service.deleteAccount({ userId: user.userId });

    const response = await ctx.app.inject({
      method: "POST",
      url: "/auth/refresh",
      payload: { refreshToken: user.refreshToken },
    });
    assert.equal(response.statusCode, 401);
  });

  for (const failOn of COLLECTIONS.filter((name) => ACCOUNT_DATA_RULES[name].kind === AccountDataRuleKind.Delete)) {
    it(`is finished by the sweep after a stop at ${failOn}`, async () => {
      const logged = mock.method(console, "error", () => undefined);
      const user = await ctx.createUser();
      await fill(user);
      accessor.failOn = failOn;

      await service.deleteAccount({ userId: user.userId });

      assert.equal(failures.length, 1);
      assert.deepEqual(logged.mock.calls[0]?.arguments[1], { errorType: "TypeError" });
      assert.equal((await countOf(user)).users, 1);
      assert.equal((await record()).stage, AccountDeletionStage.Delete);

      accessor.failOn = null;
      await service.sweep();
      assert.equal((await record()).stage, AccountDeletionStage.Delete, "the lease still holds");

      now = new Date(now.getTime() + 6 * MINUTE_MS);
      await service.sweep();
      assert.deepEqual(await countOf(user), {});
      const saved = await record();
      assert.equal(saved.stage, AccountDeletionStage.CleanUp);
      // Counted from the pass that worked, because tokens could be issued until then.
      assert.equal(saved.dueAt.toISOString(), "2026-12-31T12:26:00.000Z");
      assert.equal(saved.issueReports?.length, 1);
    });
  }

  it("removes after 20 minutes what was written in between, and keeps the new report's id", async () => {
    const user = await ctx.createUser();
    await fill(user);
    await service.deleteAccount({ userId: user.userId });
    await fill(user);

    now = new Date(now.getTime() + 19 * MINUTE_MS);
    await service.sweep();
    assert.notDeepEqual(await countOf(user), {});

    now = new Date(now.getTime() + MINUTE_MS);
    await service.sweep();
    assert.deepEqual(await countOf(user), {});
    const saved = await record();
    assert.equal(saved.stage, AccountDeletionStage.DatabaseDone);
    assert.equal(saved.issueReports?.length, 2);
    assert.equal(relay.accountCalls.length, 1);
  });

  it("records an account once, also when asked twice at the same time", async () => {
    const user = await ctx.createUser();

    await Promise.all([service.deleteAccount(user), service.deleteAccount(user)]);
    await service.deleteAccount(user);

    assert.equal(await service.isRecorded(user), true);
    await record();
  });

  it("stays open until both outside parts are done, then forgets the account", async () => {
    const user = await ctx.createUser();
    await fill(user);
    await service.deleteAccount(user);
    const { requestId } = await record();
    assert.equal(await repo.finishPart({ requestId, part: AccountDeletionPart.Statistics, at: now }), false);
    assert.equal((await repo.findStatisticsKeys({ requestId }))?.userKey, userKeyOf(user));

    now = new Date(now.getTime() + 20 * MINUTE_MS);
    await service.sweep();
    now = new Date(now.getTime() + 3 * 24 * 60 * MINUTE_MS);
    assert.deepEqual(await service.countOpen(), {
      open: 1,
      database: 0,
      githubCopies: 1,
      statistics: 1,
      oldestOpenDays: 3,
    });

    const lines: string[] = [];
    const command = (args: string[]) =>
      runAccountDeletions({
        args,
        env: { MONGODB_URI: process.env.MONGODB_URI },
        print: (line) => lines.push(line),
      });
    assert.equal(await command(["list"]), 0);
    assert.equal(lines.length, 1);
    assert.ok(lines[0]?.includes(requestId));
    assert.ok(!lines[0]?.includes(user.userId) && !lines[0]?.includes(userKeyOf(user)));
    assert.equal(await command(["done", requestId, "github_copies"]), 0);
    assert.equal((await service.countOpen()).githubCopies, 0);
    assert.equal(await command(["done", requestId, "somewhere"]), 1);
    assert.equal(await command(["done", requestId, "statistics"]), 0);

    const closed = await record();
    assert.deepEqual(Object.keys(closed).sort(), [
      "_id",
      "claimedUntil",
      "closedAt",
      "dueAt",
      "githubCopiesDeletedAt",
      "requestId",
      "requestedAt",
      "stage",
      "statisticsDeletedAt",
    ]);
    assert.equal((await service.countOpen()).open, 0);
    assert.equal(await repo.findStatisticsKeys({ requestId }), null);
  });

  it("expires a finished request after 365 days and never an open one", async () => {
    const day = 24 * 60 * MINUTE_MS;
    const ids: string[] = [];
    for (const [index, closedAt] of [
      null,
      new Date(Date.now() - 364 * day),
      new Date(Date.now() - 366 * day),
    ].entries()) {
      const work = await repo.insertLeased({
        userId: new ObjectId().toHexString(),
        keys: { userKey: "a".repeat(64), legacyFirebaseUserId: "b".repeat(64) },
        now: new Date(Date.now() - 1000 * day),
        leaseUntil: now,
      });
      assert.ok(work);
      await collection(AuthDbCollection.AccountDeletions).updateOne({ _id: work.id }, { $set: { closedAt } });
      ids[index] = work.id.toHexString();
    }

    // MongoDB looks for expired documents every 60 seconds; every second is enough of a wait here.
    const admin = ctx.dbAccessor.getDb(MongoDbDatabase.Auth).admin();
    await admin.command({ setParameter: 1, ttlMonitorSleepSecs: 1 });
    try {
      const deadline = Date.now() + 70_000;
      while ((await collection(AuthDbCollection.AccountDeletions).countDocuments()) > 2 && Date.now() < deadline) {
        await delay(200);
      }
    } finally {
      await admin.command({ setParameter: 1, ttlMonitorSleepSecs: 60 });
    }
    const left = await collection(AuthDbCollection.AccountDeletions).find().toArray();
    assert.deepEqual(left.map((document) => document._id.toHexString()).sort(), ids.slice(0, 2).sort());
  });

  it("has no GitHub part without issue reports", async () => {
    const user = await ctx.createUser();
    await service.deleteAccount(user);
    now = new Date(now.getTime() + 20 * MINUTE_MS);
    await service.sweep();

    assert.deepEqual(await service.countOpen(), {
      open: 1,
      database: 0,
      githubCopies: 0,
      statistics: 1,
      oldestOpenDays: 0,
    });
  });

  it("changes nothing when the deletion can't be recorded", async () => {
    const user = await ctx.createUser();
    mock.method(repo, "insertLeased", async () => {
      throw new TypeError("database went away");
    });

    await assert.rejects(service.deleteAccount(user), TypeError);

    assert.deepEqual(await countOf(user), { users: 1, oauthAccounts: 1 });
    assert.equal(relay.accountCalls.length, 0);
  });
});

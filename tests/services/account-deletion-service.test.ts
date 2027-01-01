import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ObjectId, type Document } from "mongodb";
import { PushInstallationDeletion } from "../../src/clients/firebase-installations-client.js";
import type { MongoDbAccessor } from "../../src/db/mongo-db-accessor.js";
import { productAnalyticsUserKeyFor } from "../../src/lib/product-analytics-user-key.js";
import { AccountDeletionPart, AccountDeletionStage } from "../../src/models/account-deletion.js";
import { type AccountDeletion, accountDeletionSchema } from "../../src/models/documents.js";
import { AccountDataRepository } from "../../src/repositories/account-data-repo.js";
import { AccountDeletionRepository } from "../../src/repositories/account-deletion-repo.js";
import { DailyUsageRepository } from "../../src/repositories/daily-usage-repo.js";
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
  let pushFailures: unknown[];
  let deletePushId: (args: { installationId: string }) => Promise<PushInstallationDeletion>;
  let now: Date;

  beforeEach(async () => {
    ctx = await createTestApp();
    accessor = new FailingAccessor(ctx.dbAccessor);
    relay = new FakeRelay();
    relayConnectionService = new RelayConnectionService({ relay, onCallFailed: () => undefined, retryDelaysMs: [] });
    repo = new AccountDeletionRepository(ctx.dbAccessor);
    failures = [];
    pushFailures = [];
    deletePushId = async () => PushInstallationDeletion.Deleted;
    now = new Date("2026-12-31T12:00:00.000Z");
    service = new AccountDeletionService({
      deletionRepo: repo,
      dataRepo: new AccountDataRepository(accessor.asAccessor()),
      userRepo: new UserRepository(ctx.dbAccessor),
      relayConnectionService,
      pseudonymizationKey: testProductAnalyticsPseudonymizationKey,
      pushInstallations: { delete: (args) => deletePushId(args) },
      onPassFailed: ({ error }) => failures.push(error),
      onPushIdFailed: ({ error }) => pushFailures.push(error),
      pushTimeoutMs: 50,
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
    assert.equal(saved.dueAt.toISOString(), "2026-12-31T12:35:00.000Z");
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
      assert.equal(saved.dueAt.toISOString(), "2026-12-31T12:41:00.000Z");
      assert.equal(saved.issueReports?.length, 1);
    });
  }

  it("removes after 35 minutes what was written in between, and keeps the new report's id", async () => {
    const user = await ctx.createUser();
    await fill(user);
    await service.deleteAccount({ userId: user.userId });
    await fill(user);

    now = new Date(now.getTime() + 31 * MINUTE_MS);
    await service.sweep();
    assert.notDeepEqual(await countOf(user), {});
    // A voice session that began with the last valid access token ends about now.
    await new DailyUsageRepository(ctx.dbAccessor).incrementTranscriptionSeconds(user.userId, 900);

    now = new Date(now.getTime() + 4 * MINUTE_MS);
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

    now = new Date(now.getTime() + 35 * MINUTE_MS);
    await service.sweep();
    now = new Date(now.getTime() + 3 * 24 * 60 * MINUTE_MS);
    assert.deepEqual(await service.countOpen(), {
      open: 1,
      database: 0,
      githubCopies: 1,
      statistics: 1,
      pushIds: 0,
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
    now = new Date(now.getTime() + 35 * MINUTE_MS);
    await service.sweep();

    assert.deepEqual(await service.countOpen(), {
      open: 1,
      database: 0,
      githubCopies: 0,
      statistics: 1,
      pushIds: 0,
      oldestOpenDays: 0,
    });
  });

  describe("push ids at Firebase", () => {
    // Made up: 22 characters, as Firebase's installation ids.
    const FIRST_ID = "cMadeUpInstallation_01";
    const SECOND_ID = "dMadeUpInstallation-02";
    const HOUR_MS = 60 * MINUTE_MS;

    const addDevice = (args: { userId: string; token: string }) =>
      collection(AuthDbCollection.DeviceTokens).insertOne({ userId: new ObjectId(args.userId), token: args.token });

    it("are deleted before our rows, from both kinds of rows", async () => {
      const user = await ctx.createUser();
      await addDevice({ ...user, token: FIRST_ID });
      await addDevice({ ...user, token: `${SECOND_ID}:rest-of-the-token` });
      await addDevice({ ...user, token: "not a token of Firebase" });
      const asked: string[] = [];
      deletePushId = async ({ installationId }) => {
        assert.equal((await countOf(user)).deviceTokens, 3);
        assert.ok((await record()).pushInstallationIds?.includes(installationId), "saved before it is deleted");
        asked.push(installationId);
        return PushInstallationDeletion.Deleted;
      };

      await service.deleteAccount(user);

      assert.deepEqual(asked.sort(), [FIRST_ID, SECOND_ID]);
      assert.deepEqual((await record()).pushInstallationIds, []);
      assert.deepEqual(await countOf(user), {});
      assert.deepEqual([...failures, ...pushFailures], []);
    });

    it("stay in the record until Firebase confirms, and only then the request can close", async () => {
      const logged = mock.method(console, "warn", () => undefined);
      const user = await ctx.createUser();
      await addDevice({ ...user, token: FIRST_ID });
      await addDevice({ ...user, token: SECOND_ID });
      let asked = 0;
      deletePushId = async ({ installationId }) => {
        asked += 1;
        if (installationId === FIRST_ID) {
          throw new TypeError(`no answer for ${installationId}`);
        }
        return PushInstallationDeletion.Deleted;
      };

      await service.deleteAccount(user);
      assert.deepEqual(await countOf(user), {}, "Firebase doesn't hold up our own deletion");
      assert.deepEqual((await record()).pushInstallationIds, [FIRST_ID]);
      assert.deepEqual(failures, []);
      assert.equal(pushFailures.length, 1);
      assert.ok(!JSON.stringify(logged.mock.calls.map((call) => call.arguments)).includes(FIRST_ID));

      now = new Date(now.getTime() + 35 * MINUTE_MS);
      await service.sweep();
      assert.equal(asked, 3);
      const { requestId, stage } = await record();
      assert.equal(stage, AccountDeletionStage.DatabaseDone);
      assert.equal((await service.countOpen()).pushIds, 1);
      await repo.finishPart({ requestId, part: AccountDeletionPart.Statistics, at: now });
      assert.equal((await record()).closedAt, null);

      now = new Date(now.getTime() + HOUR_MS - MINUTE_MS);
      await service.sweep();
      assert.equal(asked, 3, "not before the hour is over");
      now = new Date(now.getTime() + MINUTE_MS);
      await service.sweep();
      assert.equal(asked, 4);
      assert.deepEqual((await record()).pushInstallationIds, [FIRST_ID]);

      deletePushId = async () => PushInstallationDeletion.Deleted;
      now = new Date(now.getTime() + HOUR_MS);
      await service.sweep();
      const closed = await record();
      assert.equal(closed.closedAt?.getTime(), now.getTime());
      assert.ok(!("pushInstallationIds" in closed) && !("pushDeletionConfirmed" in closed) && !("userId" in closed));
    });

    it("stay in the record while Firebase finds none of them", async () => {
      const logged = mock.method(console, "warn", () => undefined);
      const user = await ctx.createUser();
      await addDevice({ ...user, token: FIRST_ID });
      await addDevice({ ...user, token: SECOND_ID });
      deletePushId = async () => PushInstallationDeletion.NotFound;

      await service.deleteAccount(user);

      assert.deepEqual(await countOf(user), {});
      assert.deepEqual((await record()).pushInstallationIds?.sort(), [FIRST_ID, SECOND_ID]);
      assert.deepEqual(
        logged.mock.calls.map((call) => call.arguments[1]),
        [{ count: 2 }],
      );

      deletePushId = async ({ installationId }) =>
        installationId === FIRST_ID ? PushInstallationDeletion.Deleted : PushInstallationDeletion.NotFound;
      now = new Date(now.getTime() + 35 * MINUTE_MS);
      await service.sweep();
      assert.deepEqual((await record()).pushInstallationIds, []);
    });

    it("can be marked as done by an operator", async () => {
      mock.method(console, "warn", () => undefined);
      const user = await ctx.createUser();
      await addDevice({ ...user, token: FIRST_ID });
      deletePushId = async () => PushInstallationDeletion.NotFound;
      await service.deleteAccount(user);
      now = new Date(now.getTime() + 35 * MINUTE_MS);
      await service.sweep();
      const { requestId } = await record();
      await repo.finishPart({ requestId, part: AccountDeletionPart.Statistics, at: now });

      const lines: string[] = [];
      const command = (args: string[]) =>
        runAccountDeletions({
          args,
          env: { MONGODB_URI: process.env.MONGODB_URI },
          print: (line) => lines.push(line),
        });
      assert.equal(await command(["list"]), 0);
      assert.ok(lines[0]?.includes('"openPushIds":1') && !lines[0].includes(FIRST_ID));
      assert.equal(await command(["done", requestId, "push_ids"]), 0);
      assert.equal(await command(["done", requestId, "push_ids"]), 0, "a second time changes nothing");

      const closed = await record();
      assert.ok(closed.closedAt);
      assert.ok(!("pushInstallationIds" in closed) && !("userId" in closed));
    });

    it("count as gone when not found after another one was confirmed earlier", async () => {
      mock.method(console, "warn", () => undefined);
      const user = await ctx.createUser();
      await addDevice({ ...user, token: FIRST_ID });
      await addDevice({ ...user, token: SECOND_ID });
      deletePushId = async ({ installationId }) => {
        if (installationId === FIRST_ID) {
          throw new TypeError("no answer");
        }
        return PushInstallationDeletion.Deleted;
      };
      await service.deleteAccount(user);
      deletePushId = async () => PushInstallationDeletion.NotFound;

      now = new Date(now.getTime() + 35 * MINUTE_MS);
      await service.sweep();

      assert.deepEqual((await record()).pushInstallationIds, []);
    });

    it("are left alone once another account uses the device", async () => {
      const user = await ctx.createUser();
      const other = await ctx.createUser();
      await addDevice({ ...user, token: FIRST_ID });
      deletePushId = async () => {
        throw new TypeError("no answer");
      };
      mock.method(console, "warn", () => undefined);
      await service.deleteAccount(user);
      await addDevice({ ...other, token: `${FIRST_ID}:rest-of-the-token` });
      deletePushId = async () => assert.fail("asked for the id of another account");

      now = new Date(now.getTime() + 35 * MINUTE_MS);
      await service.sweep();

      assert.deepEqual((await record()).pushInstallationIds, []);
      assert.equal(pushFailures.length, 1);
      assert.equal((await countOf(other)).deviceTokens, 1);
    });

    it("don't hold up the deletion when Firebase never answers", async () => {
      mock.method(console, "warn", () => undefined);
      const user = await ctx.createUser();
      await addDevice({ ...user, token: FIRST_ID });
      deletePushId = () => new Promise(() => undefined);

      await service.deleteAccount(user);

      assert.deepEqual(await countOf(user), {});
      assert.deepEqual((await record()).pushInstallationIds, [FIRST_ID]);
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

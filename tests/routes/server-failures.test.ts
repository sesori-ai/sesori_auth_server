import { inspect } from "node:util";
import { MongoServerError } from "mongodb";
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { indexKeyMatches } from "../../src/db/mongo-db-accessor.js";
import { BadGatewayError, InternalServerError, NotFoundError } from "../../src/lib/errors.js";
import { type ServerFailure, serverFailureSchema } from "../../src/models/documents.js";
import { BackgroundTask, ServerFailureErrorType } from "../../src/models/server-failure.js";
import { todayUtcDateKey } from "../../src/repositories/daily-usage-repo.js";
import type { ServerFailureRepository } from "../../src/repositories/server-failure-repo.js";
import type { BridgeService } from "../../src/services/bridge-service.js";
import { ServerFailureService } from "../../src/services/server-failure-service.js";
import type { OptionalEmailWebhookService } from "../../src/services/optional-email-webhook-service.js";
import type { ResendWebhookVerifier } from "../../src/services/resend-webhook-verifier.js";
import { OptionalEmailWebhookStatus } from "../../src/types/optional-email.js";
import { AuthDbCollection, MongoDbDatabase } from "../../src/types/mongo.js";
import { createTestApp, type TestAppOverrides, type TestContext } from "../helpers/setup.js";

const READER_USER_IDS: string[] = [];
const ROUTE = "DELETE /auth/bridges/:bridgeId";

let revokeError: Error;
const overrides: TestAppOverrides = {
  configOverrides: { SERVER_FAILURES_READER_USER_IDS: READER_USER_IDS },
  bridgeService: {
    revokeForUser: async () => {
      throw revokeError;
    },
  } as unknown as BridgeService,
  optionalEmail: {
    webhook: {
      verifier: { verify: () => ({}) } as unknown as ResendWebhookVerifier,
      service: {
        handleVerified: async () => ({ status: OptionalEmailWebhookStatus.Retry }),
      } as unknown as OptionalEmailWebhookService,
    },
  },
};

async function revokeBridge(args: { ctx: TestContext; error: Error }) {
  revokeError = args.error;
  const user = await args.ctx.createUser();
  const response = await args.ctx.app.inject({
    method: "DELETE",
    url: "/auth/bridges/br_0123456789abcdef0123456789abcdef?token=secret-query",
    headers: { authorization: `Bearer ${user.accessToken}` },
  });
  // Lets the onResponse hook run before the caller drains the write.
  await new Promise((resolve) => setImmediate(resolve));
  return response;
}

describe("server failure counts", () => {
  let ctx: TestContext;

  before(async () => {
    ctx = await createTestApp(overrides);
  });

  after(() => ctx.cleanup());

  afterEach(async () => {
    await collection().deleteMany({});
  });

  function collection() {
    return ctx.dbAccessor.getCollection<ServerFailure>(MongoDbDatabase.Auth, AuthDbCollection.ServerFailures);
  }

  async function stored(): Promise<ServerFailure[]> {
    await ctx.serverFailureService.drain();
    return collection().find().toArray();
  }

  it("counts a 500 once, with the route template and only the allowed fields", async () => {
    const response = await revokeBridge({ ctx, error: new TypeError("secret message") });

    assert.equal(response.statusCode, 500);
    const [failure, ...others] = await stored();
    assert.ok(failure);
    assert.equal(others.length, 0);
    assert.equal(serverFailureSchema.strict().safeParse(failure).success, true);
    const { _id, ...fields } = failure;
    assert.deepEqual(fields, {
      day: new Date(todayUtcDateKey()),
      route: ROUTE,
      status: 500,
      errorType: ServerFailureErrorType.Unknown,
      count: 1,
    });
  });

  it("adds up equal failures and names our own error types", async () => {
    await revokeBridge({ ctx, error: new BadGatewayError() });
    await revokeBridge({ ctx, error: new BadGatewayError() });
    await revokeBridge({ ctx, error: new Error("other") });

    const counts = (await stored()).map(({ status, errorType, count }) => ({ status, errorType, count }));
    assert.deepEqual(
      counts.sort((a, b) => b.count - a.count),
      [
        { status: 502, errorType: ServerFailureErrorType.BadGatewayError, count: 2 },
        { status: 500, errorType: ServerFailureErrorType.Unknown, count: 1 },
      ],
    );
  });

  it("counts a 5xx that a route sends without throwing", async () => {
    const response = await ctx.app.inject({
      method: "POST",
      url: "/webhooks/resend",
      headers: { "content-type": "application/json", "svix-id": "id", "svix-timestamp": "0", "svix-signature": "s" },
      payload: "{}",
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(response.statusCode, 503);
    const [failure] = await stored();
    assert.equal(failure?.route, "POST /webhooks/resend");
    assert.equal(failure?.status, 503);
    assert.equal(failure?.errorType, ServerFailureErrorType.Unknown);
  });

  it("counts a background failure by its task, without anything from the error", async () => {
    ctx.serverFailureService.recordBackground({
      task: BackgroundTask.IssueReportMirror,
      error: new Error("secret detail"),
    });

    const [failure] = await stored();
    assert.equal(serverFailureSchema.strict().safeParse(failure).success, true);
    assert.equal(failure?.route, "background issue-report-mirror");
    assert.equal(failure?.status, 500);
    assert.equal(failure?.errorType, ServerFailureErrorType.Unknown);
    assert.ok(!JSON.stringify(failure).includes("secret"));
  });

  it("does not count a 4xx", async () => {
    const response = await revokeBridge({ ctx, error: new NotFoundError() });

    assert.equal(response.statusCode, 404);
    assert.deepEqual(await stored(), []);
  });

  it("returns the counts to a listed account and refuses everyone else", async () => {
    await revokeBridge({ ctx, error: new BadGatewayError() });
    await ctx.serverFailureService.drain();
    const reader = await ctx.createUser();
    const other = await ctx.createUser();
    READER_USER_IDS.push(reader.userId);
    const read = (accessToken: string) =>
      ctx.app.inject({
        method: "GET",
        url: "/auth/server-failures",
        headers: { authorization: `Bearer ${accessToken}` },
      });

    const allowed = await read(reader.accessToken);
    assert.equal(allowed.statusCode, 200);
    assert.deepEqual(allowed.json(), {
      failures: [{ day: todayUtcDateKey(), route: ROUTE, status: 502, errorType: "BadGatewayError", count: 1 }],
    });
    assert.equal((await read(other.accessToken)).statusCode, 403);
    assert.equal((await ctx.app.inject({ method: "GET", url: "/auth/server-failures" })).statusCode, 401);
  });

  it("shows only counts of the open account deletions, and only to a listed account", async () => {
    const reader = await ctx.createUser();
    READER_USER_IDS.push(reader.userId);
    const user = await ctx.createUser();
    await ctx.accountDeletionService.deleteAccount({ userId: user.userId });
    const read = (accessToken: string) =>
      ctx.app.inject({
        method: "GET",
        url: "/auth/account-deletions/open",
        headers: { authorization: `Bearer ${accessToken}` },
      });

    assert.equal((await read((await ctx.createUser()).accessToken)).statusCode, 403);
    assert.deepEqual((await read(reader.accessToken)).json(), {
      open: 1,
      database: 1,
      githubCopies: 1,
      statistics: 1,
      pushIds: 0,
      oldestOpenDays: 0,
    });
  });

  it("deletes a count 30 days after its day", async () => {
    const ttl = (await collection().indexes()).find((index) => indexKeyMatches(index.key, { day: 1 }));

    assert.equal(ttl?.expireAfterSeconds, 2_592_000);
  });
});

describe("the log line of a failed request", () => {
  const id = "65f000000000000000000abc";
  const duplicateKey = new MongoServerError({
    message: `E11000 duplicate key error dup key: { userId: ObjectId('${id}') }`,
    code: 11000,
    keyValue: { userId: id },
  });

  for (const { name, error } of [
    { name: "an unhandled error", error: duplicateKey },
    { name: "the cause of our own error", error: new InternalServerError({ nestedError: duplicateKey }) },
  ]) {
    it(`gives the type and code of ${name}, never what it quotes`, async (t) => {
      const logged = t.mock.method(console, "error", () => undefined);
      const ctx = await createTestApp(overrides);
      try {
        const response = await revokeBridge({ ctx, error });

        assert.equal(response.statusCode, 500);
        const line = inspect(logged.mock.calls[0]?.arguments, { depth: null });
        assert.match(line, /MongoServerError/);
        assert.match(line, /11000/);
        assert.equal(line.includes(id), false);
      } finally {
        await ctx.cleanup();
      }
    });
  }
});

describe("server failure counts when the database write fails", () => {
  it("leaves the answer unchanged and logs only the error's type", async (t) => {
    const logged = t.mock.method(console, "error", () => undefined);
    let writes = 0;
    const serverFailureService = new ServerFailureService({
      serverFailureRepo: {
        increment: async () => {
          writes += 1;
          throw new Error("secret write detail");
        },
      } as unknown as ServerFailureRepository,
    });
    const ctx = await createTestApp({ ...overrides, serverFailureService });
    try {
      const response = await revokeBridge({ ctx, error: new BadGatewayError() });
      await serverFailureService.drain();

      assert.equal(response.statusCode, 502);
      assert.deepEqual(response.json(), { error: "bad_gateway" });
      assert.equal(writes, 1);
      assert.deepEqual(
        logged.mock.calls.map((call) => call.arguments),
        [["[ServerFailures] write failed", { errorType: "Error" }]],
      );
    } finally {
      await ctx.cleanup();
    }
  });
});

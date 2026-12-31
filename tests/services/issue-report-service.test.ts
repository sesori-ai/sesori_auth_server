import { inspect } from "node:util";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { ObjectId } from "mongodb";
import type { IssueReport } from "../../src/models/documents.js";
import { IssueReportSource, type SubmitIssueReportBody } from "../../src/models/issue-report.js";
import { DevicePlatform } from "../../src/models/device.js";
import { IssueReportRepository } from "../../src/repositories/issue-report-repo.js";
import { IssueReportService } from "../../src/services/issue-report-service.js";
import { AuthDbCollection, MongoDbDatabase } from "../../src/types/mongo.js";
import { FakeGithubIssues } from "../helpers/fake-github-issues.js";
import { createTestApp, type TestContext } from "../helpers/setup.js";

function report(args: { title: string }): SubmitIssueReportBody {
  return {
    submissionId: randomUUID(),
    title: args.title,
    description: "Something broke.",
    source: IssueReportSource.Settings,
    platform: DevicePlatform.ios,
    contactAllowed: false,
  };
}

async function waitFor(condition: () => boolean): Promise<void> {
  while (!condition()) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

describe("IssueReportService mirroring", () => {
  let ctx: TestContext;
  let repo: IssueReportRepository;
  let mirrorFailures: unknown[];

  before(async () => {
    ctx = await createTestApp();
    repo = new IssueReportRepository(ctx.dbAccessor);
  });

  after(async () => {
    await ctx.cleanup();
  });

  beforeEach(async () => {
    mirrorFailures = [];
    await reports().deleteMany({});
  });

  function reports() {
    return ctx.dbAccessor.getCollection<IssueReport>(MongoDbDatabase.Auth, AuthDbCollection.IssueReports);
  }

  function createService(args: { github: FakeGithubIssues }): IssueReportService {
    return new IssueReportService({
      issueReportRepo: repo,
      github: args.github,
      onMirrorFailed: ({ error }) => mirrorFailures.push(error),
    });
  }

  // Stores a report the way a crashed inline mirror leaves it: unmirrored, lease expired.
  async function seedExpired(args: { title: string }): Promise<string> {
    const past = new Date(Date.now() - 60_000);
    const stored = await repo.insertLeased({
      userId: new ObjectId().toHexString(),
      report: report(args),
      now: past,
      leaseUntil: past,
    });
    assert.ok(stored);
    return stored.id;
  }

  it("never lets a sweep take a report a request is still mirroring inline", async () => {
    const github = new FakeGithubIssues();
    github.delayMs = 50;
    const service = createService({ github });

    const inline = service.submit({ userId: new ObjectId().toHexString(), report: report({ title: "held open" }) });
    await waitFor(() => github.started === 1);
    const sweep = await createService({ github }).mirrorUnmirrored();
    assert.deepEqual(await inline, { duplicate: false });

    assert.equal(sweep.mirrored, 0);
    assert.equal(github.started, 1);
    assert.deepEqual(
      github.calls.map((call) => call.title),
      ["held open"],
    );
  });

  it("reclaims expired leases, each report exactly once across two concurrent sweepers", async () => {
    const titles = ["one", "two", "three", "four"];
    for (const title of titles) {
      await seedExpired({ title });
    }
    const github = new FakeGithubIssues();
    github.delayMs = 10;
    const first = createService({ github });
    const second = createService({ github });

    const [a, b] = await Promise.all([first.mirrorUnmirrored(), second.mirrorUnmirrored()]);

    assert.equal(a.mirrored + b.mirrored, titles.length);
    assert.deepEqual(github.calls.map((call) => call.title).sort(), [...titles].sort());
    const numbers = (await reports().find().toArray()).map((document) => document.githubIssueNumber);
    assert.equal(new Set(numbers).size, titles.length);
    assert.equal(numbers.includes(null), false);
  });

  it("mirrors a report whose lease was live at one sweep in a later sweep after it expires", async () => {
    // An instance died mid-mirror moments ago: its lease is still live.
    const now = new Date();
    const stored = await repo.insertLeased({
      userId: new ObjectId().toHexString(),
      report: report({ title: "crashed mid-mirror" }),
      now,
      leaseUntil: new Date(now.getTime() + 50),
    });
    assert.ok(stored);
    const github = new FakeGithubIssues();
    const service = createService({ github });

    assert.equal((await service.mirrorUnmirrored()).mirrored, 0);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal((await service.mirrorUnmirrored()).mirrored, 1);

    assert.deepEqual(
      github.calls.map((call) => call.title),
      ["crashed mid-mirror"],
    );
  });

  it("sweeps on start, and dispose waits for the running sweep", async () => {
    await seedExpired({ title: "left by a previous run" });
    const github = new FakeGithubIssues();
    github.delayMs = 20;
    const service = createService({ github });

    service.start();
    await service.dispose();

    assert.deepEqual(
      github.calls.map((call) => call.title),
      ["left by a previous run"],
    );
  });

  it("after dispose, finishes only the mirror in flight and leaves queued reports unclaimed", async () => {
    await seedExpired({ title: "in flight" });
    const queuedId = await seedExpired({ title: "queued" });
    const github = new FakeGithubIssues();
    let release = (): void => {};
    github.hold = new Promise((resolve) => {
      release = resolve;
    });
    const service = createService({ github });

    service.start();
    await waitFor(() => github.started === 1);
    const disposed = service.dispose();
    release();
    await disposed;

    assert.deepEqual(
      github.calls.map((call) => call.title),
      ["in flight"],
    );
    const queued = await reports().findOne({ _id: new ObjectId(queuedId) });
    assert.ok(queued);
    assert.equal(queued.githubIssueNumber, null);
    assert.ok(queued.mirrorClaimedUntil < new Date());
  });

  it("stops the sweep at the first failure and releases that report for the next start", async () => {
    const id = await seedExpired({ title: "first" });
    await seedExpired({ title: "second" });
    const github = new FakeGithubIssues();
    github.failWith = new Error("GITHUB_INSTALLATION_TOKEN_FAILED status=401");
    const errorLog = mock.method(console, "error", () => {});
    try {
      const result = await createService({ github }).mirrorUnmirrored();

      assert.equal(result.mirrored, 0);
      assert.equal(github.started, 1);
      assert.deepEqual(mirrorFailures, [github.failWith]);
      assert.doesNotMatch(inspect(errorLog.mock.calls[0]?.arguments), /GITHUB_INSTALLATION_TOKEN_FAILED/);
    } finally {
      errorLog.mock.restore();
    }

    github.failWith = null;
    const retry = await createService({ github }).mirrorUnmirrored();

    assert.equal(retry.mirrored, 2);
    assert.equal(github.calls[0].title, "first");
    assert.ok(github.calls[0].body.includes(id));
  });
});

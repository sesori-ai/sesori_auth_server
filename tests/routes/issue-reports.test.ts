import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";
import { ObjectId } from "mongodb";
import type { IssueReport } from "../../src/models/documents.js";
import { AuthDbCollection, MongoDbDatabase } from "../../src/types/mongo.js";
import { FakeGithubIssues } from "../helpers/fake-github-issues.js";
import { createTestApp, type TestContext } from "../helpers/setup.js";

const VALID_BODY = {
  submissionId: "todo_abc123",
  title: "  Session list stays empty ",
  description: "After reconnecting, the session list is empty until I restart the app.",
  source: "agent",
  platform: "macos",
  contactAllowed: true,
  versions: { appVersion: "2.0.1", os: "macOS 26.1", bridgeVersion: "2.0.0", harness: "codex", harnessVersion: "0.9" },
  excerpt: "Error: ``` relay closed (4006)",
};

// The global limiter exempts loopback, so the rate-limit test uses a routable address.
const RATE_LIMIT_ADDRESS = "198.51.100.77";

describe("/issue-reports routes", () => {
  let ctx: TestContext;
  const github = new FakeGithubIssues();

  before(async () => {
    ctx = await createTestApp({ issueReportGithub: github });
  });

  after(async () => {
    await ctx.cleanup();
  });

  function reports() {
    return ctx.dbAccessor.getCollection<IssueReport>(MongoDbDatabase.Auth, AuthDbCollection.IssueReports);
  }

  function reportsOf(userId: string) {
    return reports()
      .find({ userId: new ObjectId(userId) })
      .toArray();
  }

  function postReport(accessToken: string | null, body: unknown, remoteAddress?: string) {
    return ctx.app.inject({
      method: "POST",
      url: "/issue-reports",
      headers: {
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        "content-type": "application/json",
      },
      payload: JSON.stringify(body),
      ...(remoteAddress ? { remoteAddress } : {}),
    });
  }

  it("stores the report, mirrors it without the account, and responds 201", async () => {
    const user = await ctx.createUser();
    const callsBefore = github.calls.length;

    const res = await postReport(user.accessToken, VALID_BODY);

    assert.equal(res.statusCode, 201);
    assert.deepEqual(res.json(), { ok: true, duplicate: false });
    const [document] = await reportsOf(user.userId);
    assert.equal(document.submissionId, "todo_abc123");
    assert.equal(document.title, "Session list stays empty");
    assert.equal(document.contactAllowed, true);
    assert.deepEqual(document.versions, VALID_BODY.versions);
    assert.equal(document.excerpt, VALID_BODY.excerpt);
    assert.equal(typeof document.githubIssueNumber, "number");

    assert.equal(github.calls.length, callsBefore + 1);
    const issue = github.calls[callsBefore];
    assert.equal(issue.title, "Session list stays empty");
    assert.deepEqual(issue.labels, ["needs-triage", "source:agent", "platform:macos"]);
    assert.ok(issue.body.includes(document._id.toHexString()));
    assert.ok(issue.body.includes(VALID_BODY.description));
    assert.ok(issue.body.includes("- Harness: codex 0.9"));
    assert.ok(issue.body.includes("````text\nError: ``` relay closed (4006)\n````"));
    assert.equal(issue.body.includes(user.userId), false);
  });

  it("acknowledges a resend of the same submissionId as a duplicate, even with an edited title", async () => {
    const user = await ctx.createUser();
    const other = await ctx.createUser();
    assert.equal((await postReport(user.accessToken, VALID_BODY)).statusCode, 201);
    const callsBefore = github.calls.length;

    const res = await postReport(user.accessToken, { ...VALID_BODY, title: "Edited title" });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ok: true, duplicate: true });
    assert.equal((await reportsOf(user.userId)).length, 1);
    assert.equal(github.calls.length, callsBefore);
    assert.deepEqual((await postReport(other.accessToken, VALID_BODY)).json(), { ok: true, duplicate: false });
  });

  it("stores and mirrors two reports with the same title but different submissionIds", async () => {
    const user = await ctx.createUser();
    const callsBefore = github.calls.length;

    const first = await postReport(user.accessToken, { ...VALID_BODY, submissionId: randomUUID() });
    const second = await postReport(user.accessToken, { ...VALID_BODY, submissionId: randomUUID() });

    assert.deepEqual([first.statusCode, second.statusCode], [201, 201]);
    assert.equal((await reportsOf(user.userId)).length, 2);
    assert.equal(github.calls.length, callsBefore + 2);
  });

  it("keeps the report unmirrored with a released lease when GitHub fails, without logging its text", async () => {
    const user = await ctx.createUser();
    github.failWith = new Error("GITHUB_ISSUE_CREATE_FAILED status=502");
    const errorLog = mock.method(console, "error", () => {});
    try {
      const res = await postReport(user.accessToken, VALID_BODY);

      assert.equal(res.statusCode, 201);
      const [document] = await reportsOf(user.userId);
      assert.equal(document.githubIssueNumber, null);
      assert.ok(document.mirrorClaimedUntil < new Date());
      assert.equal(errorLog.mock.callCount(), 1);
      const logged = JSON.stringify(errorLog.mock.calls.map((call) => call.arguments));
      assert.equal(logged.includes("session list is empty"), false);
    } finally {
      github.failWith = null;
      errorLog.mock.restore();
    }
  });

  it("keeps a typed address with the report, out of the issue and the log, and only while contact is allowed", async () => {
    const user = await ctx.createUser();
    const contactEmail = "maya.orders@example.com";
    const calls = github.calls.length;
    const logs = [mock.method(console, "log", () => {}), mock.method(console, "error", () => {})];
    const output = mock.method(process.stdout, "write", () => true);
    try {
      github.failWith = new Error("GITHUB_ISSUE_CREATE_FAILED status=502");
      assert.equal((await postReport(user.accessToken, { ...VALID_BODY, contactEmail })).statusCode, 201);
      github.failWith = null;
      for (const contactAllowed of [true, false]) {
        const body = { ...VALID_BODY, submissionId: randomUUID(), contactAllowed, contactEmail };
        assert.equal((await postReport(user.accessToken, body)).statusCode, 201);
      }
    } finally {
      github.failWith = null;
      output.mock.restore();
      logs.forEach((log) => log.mock.restore());
    }

    const stored = await reportsOf(user.userId);
    assert.equal(stored.length, 3);
    for (const document of stored) {
      assert.equal(document.contactEmail, document.contactAllowed ? contactEmail : undefined);
    }
    const issues = JSON.stringify(github.calls.slice(calls));
    const logged = JSON.stringify([...logs, output].flatMap((log) => log.mock.calls.map((call) => call.arguments)));
    assert.ok(issues.includes("Contact allowed"));
    assert.equal(issues.includes(contactEmail), false);
    assert.equal(logged.includes(contactEmail), false);
  });

  it("omits versions and excerpt when not attached", async () => {
    const user = await ctx.createUser();
    const { versions: _versions, excerpt: _excerpt, ...bare } = VALID_BODY;

    const res = await postReport(user.accessToken, { ...bare, source: "settings", contactAllowed: false });

    assert.equal(res.statusCode, 201);
    const [document] = await reportsOf(user.userId);
    assert.equal("versions" in document, false);
    assert.equal("excerpt" in document, false);
    const issue = github.calls[github.calls.length - 1];
    assert.equal(issue.body.includes("### Versions"), false);
    assert.equal(issue.body.includes("### Excerpt"), false);
  });

  it("rejects invalid payloads with 400", async () => {
    const user = await ctx.createUser();
    const { submissionId: _submissionId, ...withoutSubmissionId } = VALID_BODY;
    const invalidBodies = [
      withoutSubmissionId,
      { ...VALID_BODY, submissionId: "x".repeat(101) },
      { ...VALID_BODY, title: "   " },
      { ...VALID_BODY, title: "x".repeat(201) },
      { ...VALID_BODY, description: "x".repeat(8001) },
      { ...VALID_BODY, source: "automatic" },
      { ...VALID_BODY, platform: "web" },
      { ...VALID_BODY, contactAllowed: "yes" },
      { ...VALID_BODY, contactEmail: "maya" },
      { ...VALID_BODY, versions: { appVersion: "2.0.1" } },
      { ...VALID_BODY, excerpt: "x".repeat(16_001) },
    ];

    for (const body of invalidBodies) {
      assert.equal((await postReport(user.accessToken, body)).statusCode, 400);
    }
    assert.equal((await reportsOf(user.userId)).length, 0);
  });

  it("rejects an unauthenticated report with 401", async () => {
    assert.equal((await postReport(null, VALID_BODY)).statusCode, 401);
  });

  it("limits each account to 10 reports per hour", async () => {
    const user = await ctx.createUser();

    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const body = { ...VALID_BODY, submissionId: `report-${attempt}` };
      statuses.push((await postReport(user.accessToken, body, RATE_LIMIT_ADDRESS)).statusCode);
    }

    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(201));
    assert.equal(statuses[10], 429);
  });
});

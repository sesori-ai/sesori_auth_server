import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, it, mock } from "node:test";
import { decodeJwt } from "jose";
import { GithubIssuesClient } from "../../src/clients/github-issues-client.js";

// GitHub App keys download as PKCS#1 PEM; the env stores newlines escaped.
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

function client(): GithubIssuesClient {
  return new GithubIssuesClient({
    appId: "123",
    privateKey: privateKey.replace(/\n/g, "\\n"),
    installationId: "9",
    repo: "sesori-ai/issue-reports",
  });
}

function headerOf(init: RequestInit | undefined, name: string): string {
  const headers = new Headers(init?.headers);
  return headers.get(name) ?? "";
}

describe("GithubIssuesClient", () => {
  afterEach(() => {
    mock.restoreAll();
  });

  it("mints an installation token with an app JWT, then creates the issue", async () => {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      if (url.endsWith("/access_tokens")) {
        return new Response(JSON.stringify({ token: "ghs_installation" }), { status: 201 });
      }

      return new Response(JSON.stringify({ number: 42 }), { status: 201 });
    });

    const result = await client().createIssue({
      title: "Title",
      body: "Body",
      labels: ["needs-triage"],
      signal: AbortSignal.timeout(1_000),
    });

    assert.deepEqual(result, { issueNumber: 42 });
    assert.equal(requests[0].url, "https://api.github.com/app/installations/9/access_tokens");
    const claims = decodeJwt(headerOf(requests[0].init, "authorization").replace("Bearer ", ""));
    assert.equal(claims.iss, "123");
    assert.ok((claims.exp ?? 0) - (claims.iat ?? 0) <= 600);
    assert.equal(requests[1].url, "https://api.github.com/repos/sesori-ai/issue-reports/issues");
    assert.equal(headerOf(requests[1].init, "authorization"), "Bearer ghs_installation");
    assert.deepEqual(JSON.parse(String(requests[1].init?.body)), {
      title: "Title",
      body: "Body",
      labels: ["needs-triage"],
    });
  });

  it("fails with the status only when GitHub rejects the issue", async () => {
    mock.method(globalThis, "fetch", async (url: string) =>
      url.endsWith("/access_tokens")
        ? new Response(JSON.stringify({ token: "ghs_installation" }), { status: 201 })
        : new Response("{}", { status: 422 }),
    );

    await assert.rejects(
      client().createIssue({ title: "T", body: "secret body", labels: [], signal: AbortSignal.timeout(1_000) }),
      { message: "GITHUB_ISSUE_CREATE_FAILED status=422", code: 422 },
    );
  });
});

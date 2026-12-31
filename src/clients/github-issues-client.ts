import { createPrivateKey } from "node:crypto";
import { SignJWT } from "jose";
import { z } from "zod";

const GITHUB_API_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";

const installationTokenResponseSchema = z.object({ token: z.string().min(1) });
const createdIssueResponseSchema = z.object({ number: z.number().int().positive() });

export type CreateGithubIssueArgs = {
  title: string;
  body: string;
  labels: string[];
  signal: AbortSignal;
};

/** The one call the issue-report mirror makes; tests substitute a fake. */
export interface GithubIssueCreator {
  createIssue(args: CreateGithubIssueArgs): Promise<{ issueNumber: number }>;
}

/**
 * Opens issues in one repository as a GitHub App installation. Each call signs
 * a fresh app JWT and mints an installation token: reports are rare, so a token
 * cache would only add state. Errors carry the HTTP status, never the request
 * body.
 */
export class GithubIssuesClient implements GithubIssueCreator {
  readonly #appId: string;
  readonly #privateKey: string;
  readonly #installationId: string;
  readonly #repo: string;

  constructor(config: { appId: string; privateKey: string; installationId: string; repo: string }) {
    this.#appId = config.appId;
    this.#privateKey = config.privateKey.replace(/\\n/g, "\n");
    this.#installationId = config.installationId;
    this.#repo = config.repo;
  }

  async createIssue(args: CreateGithubIssueArgs): Promise<{ issueNumber: number }> {
    const token = await this.#installationToken({ signal: args.signal });
    const response = await fetch(`${GITHUB_API_URL}/repos/${this.#repo}/issues`, {
      method: "POST",
      headers: { ...githubHeaders({ authorization: `Bearer ${token}` }), "Content-Type": "application/json" },
      body: JSON.stringify({ title: args.title, body: args.body, labels: args.labels }),
      signal: args.signal,
    });
    if (!response.ok) {
      throw requestFailed({ name: "GITHUB_ISSUE_CREATE_FAILED", status: response.status });
    }

    const result = createdIssueResponseSchema.safeParse(await response.json());
    if (!result.success) {
      throw new Error("INVALID_GITHUB_ISSUE_RESPONSE");
    }

    return { issueNumber: result.data.number };
  }

  async #installationToken(args: { signal: AbortSignal }): Promise<string> {
    const nowSeconds = Math.floor(Date.now() / 1000);
    // Backdated a minute for clock drift; GitHub caps the lifetime at 10 minutes.
    const appJwt = await new SignJWT({})
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(this.#appId)
      .setIssuedAt(nowSeconds - 60)
      .setExpirationTime(nowSeconds + 540)
      .sign(createPrivateKey(this.#privateKey));

    const response = await fetch(`${GITHUB_API_URL}/app/installations/${this.#installationId}/access_tokens`, {
      method: "POST",
      headers: githubHeaders({ authorization: `Bearer ${appJwt}` }),
      signal: args.signal,
    });
    if (!response.ok) {
      throw requestFailed({ name: "GITHUB_INSTALLATION_TOKEN_FAILED", status: response.status });
    }

    const result = installationTokenResponseSchema.safeParse(await response.json());
    if (!result.success) {
      throw new Error("INVALID_GITHUB_INSTALLATION_TOKEN_RESPONSE");
    }

    return result.data.token;
  }
}

/** The status is also the error's `code`, which logs may show; its message they never do. */
function requestFailed(args: { name: string; status: number }): Error {
  return Object.assign(new Error(`${args.name} status=${args.status}`), { code: args.status });
}

function githubHeaders(args: { authorization: string }): Record<string, string> {
  return {
    Authorization: args.authorization,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "User-Agent": "sesori-auth-server",
  };
}

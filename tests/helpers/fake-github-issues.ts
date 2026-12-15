import type { CreateGithubIssueArgs, GithubIssueCreator } from "../../src/clients/github-issues-client.js";

/**
 * Counts every createIssue call in `started`, waits `delayMs` and `hold`, then fails while
 * `failWith` is set or records the created issue in `calls`.
 */
export class FakeGithubIssues implements GithubIssueCreator {
  readonly calls: Omit<CreateGithubIssueArgs, "signal">[] = [];
  started = 0;
  hold: Promise<void> | null = null;
  failWith: Error | null = null;
  delayMs = 0;
  #nextNumber = 1;

  async createIssue(args: CreateGithubIssueArgs): Promise<{ issueNumber: number }> {
    this.started += 1;
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }

    if (this.hold) {
      await this.hold;
    }

    if (this.failWith) {
      throw this.failWith;
    }

    this.calls.push({ title: args.title, body: args.body, labels: args.labels });
    const issueNumber = this.#nextNumber;
    this.#nextNumber += 1;
    return { issueNumber };
  }
}

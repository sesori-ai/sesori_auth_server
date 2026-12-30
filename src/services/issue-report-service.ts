import type { GithubIssueCreator } from "../clients/github-issues-client.js";
import type { IssueReportVersions, MirroredIssueReport, SubmitIssueReportBody } from "../models/issue-report.js";
import type { IssueReportRepository, MirrorableIssueReport } from "../repositories/issue-report-repo.js";

// The request waits for the inline mirror, so keep it short; a miss is picked
// up by the next sweep.
const INLINE_MIRROR_TIMEOUT_MS = 5_000;
const SWEEP_MIRROR_TIMEOUT_MS = 15_000;
// The mirror lease, far longer than either timeout. A lease left by an
// instance that died mid-mirror expires and the next sweep takes the report.
const MIRROR_LEASE_MS = 5 * 60 * 1000;
// Sweeps run at startup and then on this interval, so a report whose lease
// was still live at startup (its instance died mid-mirror) is not stranded
// until the next restart.
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

const NEEDS_TRIAGE_LABEL = "needs-triage";

export type IssueReportSubmitResult = { duplicate: boolean };

/**
 * Stores issue reports and mirrors each to the private triage repository.
 * The description and excerpt are never logged: they may hold pasted code or
 * secrets. The issue never carries the account id or email.
 */
export class IssueReportService {
  readonly #repo: IssueReportRepository;
  readonly #github: GithubIssueCreator;
  readonly #onMirrorFailed: (args: { error: unknown }) => void;
  #sweepTimer: NodeJS.Timeout | null = null;
  #runningSweep: Promise<void> | null = null;
  #disposed = false;

  constructor(deps: {
    issueReportRepo: IssueReportRepository;
    github: GithubIssueCreator;
    onMirrorFailed: (args: { error: unknown }) => void;
  }) {
    this.#repo = deps.issueReportRepo;
    this.#github = deps.github;
    this.#onMirrorFailed = deps.onMirrorFailed;
  }

  async submit(args: { userId: string; report: SubmitIssueReportBody }): Promise<IssueReportSubmitResult> {
    const now = new Date();
    // Inserted holding the lease, so a sweep on another instance leaves it to us.
    const stored = await this.#repo.insertLeased({
      userId: args.userId,
      report: args.report,
      now,
      leaseUntil: new Date(now.getTime() + MIRROR_LEASE_MS),
    });
    if (!stored) {
      return { duplicate: true };
    }

    await this.#mirror({ stored, timeoutMs: INLINE_MIRROR_TIMEOUT_MS });
    return { duplicate: false };
  }

  /** Sweeps now and then every SWEEP_INTERVAL_MS; a sweep never overlaps a running one. */
  start(): void {
    this.#sweepInBackground();
    this.#sweepTimer = setInterval(() => this.#sweepInBackground(), SWEEP_INTERVAL_MS);
    this.#sweepTimer.unref();
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }

    await this.#runningSweep;
  }

  #sweepInBackground(): void {
    if (this.#disposed || this.#runningSweep) {
      return;
    }

    this.#runningSweep = this.mirrorUnmirrored()
      .then(
        ({ mirrored }) => {
          if (mirrored > 0) {
            console.log(`[IssueReports] Sweep mirrored ${mirrored} reports`);
          }
        },
        (error: unknown) => {
          console.error("[IssueReports] Sweep failed:", error instanceof Error ? error.message : "unknown");
          this.#onMirrorFailed({ error });
        },
      )
      .finally(() => {
        this.#runningSweep = null;
      });
  }

  /**
   * Mirrors every unmirrored report whose lease has expired. Each lease is
   * taken atomically first, so neither a second instance's sweep nor a request
   * still mirroring inline opens the same issue. Stops at the first failure:
   * GitHub is likely down, and the next sweep tries again. After dispose(),
   * only the attempt in flight finishes; queued reports stay unclaimed for the
   * next process, keeping shutdown within its deadline.
   */
  async mirrorUnmirrored(): Promise<{ mirrored: number }> {
    let mirrored = 0;
    for (;;) {
      if (this.#disposed) {
        return { mirrored };
      }

      const now = new Date();
      const stored = await this.#repo.claimNextUnmirrored({
        now,
        leaseUntil: new Date(now.getTime() + MIRROR_LEASE_MS),
      });
      if (!stored) {
        return { mirrored };
      }

      if (!(await this.#mirror({ stored, timeoutMs: SWEEP_MIRROR_TIMEOUT_MS }))) {
        return { mirrored };
      }

      mirrored += 1;
    }
  }

  async #mirror(args: { stored: MirrorableIssueReport; timeoutMs: number }): Promise<boolean> {
    const { id, report } = args.stored;
    try {
      const { issueNumber } = await this.#github.createIssue({
        title: report.title,
        body: buildIssueBody({ id, report }),
        labels: [NEEDS_TRIAGE_LABEL, `source:${report.source}`, `platform:${report.platform}`],
        signal: AbortSignal.timeout(args.timeoutMs),
      });
      await this.#repo.markMirrored({ id, githubIssueNumber: issueNumber });
      return true;
    } catch (error) {
      console.error(
        `[IssueReports] Mirror failed for report ${id}:`,
        error instanceof Error ? error.message : "unknown",
      );
      this.#onMirrorFailed({ error });
      await this.#repo.releaseLease({ id });
      return false;
    }
  }
}

export function buildIssueBody(args: { id: string; report: MirroredIssueReport }): string {
  const { report } = args;
  const sections = [
    [
      `**Report:** \`${args.id}\``,
      `**Source:** ${report.source}`,
      `**Platform:** ${report.platform}`,
      `**Contact allowed:** ${report.contactAllowed ? "yes" : "no"}`,
    ].join("\n"),
    `### Description\n\n${report.description}`,
  ];
  if (report.versions) {
    sections.push(`### Versions\n\n${formatVersions({ versions: report.versions })}`);
  }

  if (report.excerpt !== undefined) {
    sections.push(`### Excerpt\n\n${fenced({ text: report.excerpt })}`);
  }

  return sections.join("\n\n");
}

function formatVersions(args: { versions: IssueReportVersions }): string {
  const { appVersion, os, bridgeVersion, harness, harnessVersion } = args.versions;
  const lines = [`- App: ${appVersion}`, `- OS: ${os}`];
  if (bridgeVersion !== undefined) {
    lines.push(`- Bridge: ${bridgeVersion}`);
  }

  if (harness !== undefined) {
    lines.push(`- Harness: ${harnessVersion === undefined ? harness : `${harness} ${harnessVersion}`}`);
  }

  return lines.join("\n");
}

// A fence longer than any backtick run in the text, so the excerpt cannot close it.
function fenced(args: { text: string }): string {
  const longestRun = Math.max(0, ...(args.text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}text\n${args.text}\n${fence}`;
}

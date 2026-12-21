import type { AuthService } from "./auth-service.js";
import { OAuthProviderName } from "../types/oauth.js";
import { type OmnioAllowlistEntry, OmnioAllowlistEntryKind } from "../types/omnio.js";

/**
 * Server-side gate for the Omnio voice test (plan D11), by the account's email, which users can see, unlike their id,
 * or by GitHub user id for GitHub accounts without a public email.
 * The client dev switch alone is not a security boundary. An account without a profile, or without a listed email or
 * GitHub id, is denied.
 */
export class OmnioAccessPolicy {
  readonly #allowedEmails: ReadonlySet<string>;
  readonly #allowedGithubUserIds: ReadonlySet<string>;
  readonly #authService: Pick<AuthService, "findUserAuthProfile">;

  constructor(args: {
    allowlist: readonly OmnioAllowlistEntry[];
    authService: Pick<AuthService, "findUserAuthProfile">;
  }) {
    const allowedEmails = new Set<string>();
    const allowedGithubUserIds = new Set<string>();
    for (const entry of args.allowlist) {
      switch (entry.kind) {
        case OmnioAllowlistEntryKind.Email:
          allowedEmails.add(entry.email.toLowerCase());
          break;
        case OmnioAllowlistEntryKind.GithubAccount:
          allowedGithubUserIds.add(entry.githubUserId);
          break;
      }
    }
    this.#allowedEmails = allowedEmails;
    this.#allowedGithubUserIds = allowedGithubUserIds;
    this.#authService = args.authService;
  }

  async isAllowed(args: { userId: string }): Promise<boolean> {
    if (this.#allowedEmails.size === 0 && this.#allowedGithubUserIds.size === 0) {
      return false;
    }

    const profile = await this.#authService.findUserAuthProfile(args.userId);
    if (!profile) {
      return false;
    }
    if (profile.provider === OAuthProviderName.Github && this.#allowedGithubUserIds.has(profile.providerUserId)) {
      return true;
    }
    return profile.email ? this.#allowedEmails.has(profile.email.trim().toLowerCase()) : false;
  }
}

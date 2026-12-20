import type { AuthService } from "./auth-service.js";

/**
 * Server-side gate for the Omnio voice test (plan D11), by the account's email, which users can see, unlike their id.
 * The client dev switch alone is not a security boundary. An account without a profile or an email is denied.
 */
export class OmnioAccessPolicy {
  readonly #allowedEmails: ReadonlySet<string>;
  readonly #authService: Pick<AuthService, "findUserAuthProfile">;

  constructor(args: { allowedEmails: readonly string[]; authService: Pick<AuthService, "findUserAuthProfile"> }) {
    this.#allowedEmails = new Set(args.allowedEmails.map((email) => email.toLowerCase()));
    this.#authService = args.authService;
  }

  async isAllowed(args: { userId: string }): Promise<boolean> {
    if (this.#allowedEmails.size === 0) {
      return false;
    }

    const email = (await this.#authService.findUserAuthProfile(args.userId))?.email;
    return email ? this.#allowedEmails.has(email.trim().toLowerCase()) : false;
  }
}

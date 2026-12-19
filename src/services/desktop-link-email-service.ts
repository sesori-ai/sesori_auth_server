import type { TransactionalEmailSender } from "../clients/resend-email-client.js";
import { AccountEmailMissingError, BadGatewayError, QuotaExceededError, UnauthenticatedError } from "../lib/errors.js";
import type { DailyUsageRepository } from "../repositories/daily-usage-repo.js";
import type { AuthService } from "./auth-service.js";
import { composeDesktopLinkEmail } from "./desktop-link-email-content.js";

/** Sends per account per UTC day; a refused request still counts, so retries can't hammer the provider. */
export const DESKTOP_LINK_EMAIL_DAILY_CAP = 3;

/**
 * Emails the desktop link to the signed-in account's own address. The
 * recipient always comes from the account record, never from the request.
 */
export class DesktopLinkEmailService {
  readonly #authService: AuthService;
  readonly #dailyUsageRepo: DailyUsageRepository;
  readonly #sender: TransactionalEmailSender;

  constructor(deps: {
    authService: AuthService;
    dailyUsageRepo: DailyUsageRepository;
    sender: TransactionalEmailSender;
  }) {
    this.#authService = deps.authService;
    this.#dailyUsageRepo = deps.dailyUsageRepo;
    this.#sender = deps.sender;
  }

  async send(args: { userId: string }): Promise<{ email: string }> {
    const profile = await this.#authService.findUserAuthProfile(args.userId);
    if (!profile) {
      throw new UnauthenticatedError({ debugMessage: "Account not found for desktop link email" });
    }

    const { email } = profile;
    if (!email) {
      throw new AccountEmailMissingError({ debugMessage: `No email on record for ${profile.provider} account` });
    }

    const { previousCount } = await this.#dailyUsageRepo.incrementDesktopLinkEmailCount({ userId: args.userId });
    if (previousCount >= DESKTOP_LINK_EMAIL_DAILY_CAP) {
      throw new QuotaExceededError({
        service: "desktop_link_email",
        debugMessage: `Daily desktop link email cap reached: ${previousCount}/${DESKTOP_LINK_EMAIL_DAILY_CAP}`,
      });
    }

    const content = composeDesktopLinkEmail({ provider: profile.provider });
    try {
      await this.#sender.send({ to: email, ...content });
    } catch (error) {
      throw new BadGatewayError({ debugMessage: "Desktop link email send failed", nestedError: error });
    }

    return { email };
  }
}

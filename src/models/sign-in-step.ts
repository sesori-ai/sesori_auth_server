import { z } from "zod";
import { AccountStatus } from "../types/account.js";
import { OAuthProviderName } from "../types/oauth.js";

/** The two steps of a browser sign-in that are counted: the confirm page was shown, and it was confirmed. */
export enum SignInStep {
  ConfirmPageShown = "confirm_page_shown",
  Confirmed = "confirmed",
}

/** Where the sign-in was started. `unknown` is an older client that doesn't say. */
export enum SignInOrigin {
  App = "app",
  Desktop = "desktop",
  Bridge = "bridge",
  Unknown = "unknown",
}

export const signInStepCountSchema = z.object({
  day: z.iso.date(), // UTC
  step: z.enum(SignInStep),
  provider: z.enum(OAuthProviderName),
  origin: z.enum(SignInOrigin),
  account: z.enum(AccountStatus), // whether this sign-in created the account
  count: z.number().int(),
});

export type SignInStepCount = z.infer<typeof signInStepCountSchema>;

export const signInStepsReplySchema = z.object({ steps: z.array(signInStepCountSchema) });

export type SignInStepsReply = z.infer<typeof signInStepsReplySchema>;

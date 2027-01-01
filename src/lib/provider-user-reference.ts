import { createHmac } from "node:crypto";
import { InternalServerError } from "./errors.js";

const accountIdPattern = /^[a-f0-9]{24}$/;
// Keeps the value apart from the analytics user key, which is an HMAC of the account id alone with the same secret.
const LABEL = "sesori-provider-user-reference-v1:";

/** What speech and text providers get instead of the account id: stable per account, not reversible without the key. */
export function providerUserReferenceFor(args: { userId: string; pseudonymizationKey: Uint8Array }): string {
  const userId = args.userId.toLowerCase();
  if (!accountIdPattern.test(userId) || args.pseudonymizationKey.byteLength < 32) {
    throw new InternalServerError({ debugMessage: "Invalid provider user reference input" });
  }
  return createHmac("sha256", args.pseudonymizationKey).update(`${LABEL}${userId}`, "utf8").digest("hex");
}

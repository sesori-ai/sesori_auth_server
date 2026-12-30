import assert from "node:assert/strict";

/** Reads the one-time value a rendered confirmation page submits with its buttons. */
export function readConfirmationToken(html: string): string {
  const token = /name="confirmationToken" value="([a-f0-9]{64})"/.exec(html)?.[1];
  assert.ok(token, "the page must carry a confirmation token");
  return token;
}

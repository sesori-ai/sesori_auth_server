import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OmnioAccessPolicy } from "../../src/services/omnio-access-policy.js";

function policy(args: { allowedEmails: string[]; email: string | null | undefined }): OmnioAccessPolicy {
  return new OmnioAccessPolicy({
    allowedEmails: args.allowedEmails,
    authService: {
      findUserAuthProfile: async (userId: string) =>
        args.email === undefined
          ? null
          : { id: userId, provider: "github", providerUserId: "p", providerUsername: "u", email: args.email },
    },
  });
}

describe("OmnioAccessPolicy", () => {
  it("allows a listed email in any case", async () => {
    assert.equal(
      await policy({ allowedEmails: ["tester@example.com"], email: "TESTER@example.COM" }).isAllowed({ userId: "u1" }),
      true,
    );
  });

  it("denies an email that is not listed", async () => {
    assert.equal(
      await policy({ allowedEmails: ["tester@example.com"], email: "other@example.com" }).isAllowed({ userId: "u1" }),
      false,
    );
  });

  it("denies everyone when the list is empty", async () => {
    assert.equal(await policy({ allowedEmails: [], email: "tester@example.com" }).isAllowed({ userId: "u1" }), false);
  });

  it("denies a profile without an email and a missing profile", async () => {
    assert.equal(
      await policy({ allowedEmails: ["tester@example.com"], email: null }).isAllowed({ userId: "u1" }),
      false,
    );
    assert.equal(
      await policy({ allowedEmails: ["tester@example.com"], email: undefined }).isAllowed({ userId: "u1" }),
      false,
    );
  });
});

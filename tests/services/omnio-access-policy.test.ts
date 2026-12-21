import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OmnioAccessPolicy } from "../../src/services/omnio-access-policy.js";
import { AUTH_PROVIDER_EMAIL, OAuthProviderName } from "../../src/types/oauth.js";
import { type OmnioAllowlistEntry, OmnioAllowlistEntryKind } from "../../src/types/omnio.js";

function emails(args: { values: string[] }): OmnioAllowlistEntry[] {
  return args.values.map((email) => ({ kind: OmnioAllowlistEntryKind.Email, email }));
}

function githubAccount(args: { githubUserId: string }): OmnioAllowlistEntry {
  return { kind: OmnioAllowlistEntryKind.GithubAccount, githubUserId: args.githubUserId };
}

function policy(args: {
  allowlist: OmnioAllowlistEntry[];
  email: string | null | undefined;
  provider?: string;
  providerUserId?: string;
}): OmnioAccessPolicy {
  return new OmnioAccessPolicy({
    allowlist: args.allowlist,
    authService: {
      findUserAuthProfile: async (userId: string) =>
        args.email === undefined
          ? null
          : {
              id: userId,
              provider: args.provider ?? OAuthProviderName.Github,
              providerUserId: args.providerUserId ?? "p",
              providerUsername: "u",
              email: args.email,
            },
    },
  });
}

describe("OmnioAccessPolicy", () => {
  it("allows a listed email in any case", async () => {
    assert.equal(
      await policy({ allowlist: emails({ values: ["tester@example.com"] }), email: "TESTER@example.COM" }).isAllowed({
        userId: "u1",
      }),
      true,
    );
  });

  it("denies an email that is not listed", async () => {
    assert.equal(
      await policy({ allowlist: emails({ values: ["tester@example.com"] }), email: "other@example.com" }).isAllowed({
        userId: "u1",
      }),
      false,
    );
  });

  it("denies everyone when the list is empty", async () => {
    assert.equal(await policy({ allowlist: [], email: "tester@example.com" }).isAllowed({ userId: "u1" }), false);
  });

  it("denies a profile without an email and a missing profile", async () => {
    assert.equal(
      await policy({ allowlist: emails({ values: ["tester@example.com"] }), email: null }).isAllowed({ userId: "u1" }),
      false,
    );
    assert.equal(
      await policy({ allowlist: emails({ values: ["tester@example.com"] }), email: undefined }).isAllowed({
        userId: "u1",
      }),
      false,
    );
  });

  it("allows a GitHub account listed by id, even without an email", async () => {
    assert.equal(
      await policy({
        allowlist: [githubAccount({ githubUserId: "123" })],
        email: null,
        providerUserId: "123",
      }).isAllowed({ userId: "u1" }),
      true,
    );
  });

  it("denies a GitHub account with another id", async () => {
    assert.equal(
      await policy({
        allowlist: [githubAccount({ githubUserId: "123" })],
        email: null,
        providerUserId: "124",
      }).isAllowed({ userId: "u1" }),
      false,
    );
  });

  it("denies another provider's account with the same provider user id", async () => {
    for (const provider of [OAuthProviderName.Google, OAuthProviderName.Apple, AUTH_PROVIDER_EMAIL]) {
      assert.equal(
        await policy({
          allowlist: [githubAccount({ githubUserId: "123" })],
          email: null,
          provider,
          providerUserId: "123",
        }).isAllowed({
          userId: "u1",
        }),
        false,
      );
    }
  });

  it("still allows a listed email next to GitHub ids", async () => {
    assert.equal(
      await policy({
        allowlist: [githubAccount({ githubUserId: "123" }), ...emails({ values: ["tester@example.com"] })],
        email: "tester@example.com",
        provider: OAuthProviderName.Google,
        providerUserId: "g-1",
      }).isAllowed({ userId: "u1" }),
      true,
    );
  });
});

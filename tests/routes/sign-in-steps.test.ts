import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { indexKeyMatches } from "../../src/db/mongo-db-accessor.js";
import { OAuthClientType } from "../../src/models/api.js";
import { type SignInStepDocument, signInStepDocumentSchema } from "../../src/models/documents.js";
import { SignInOrigin, SignInStep } from "../../src/models/sign-in-step.js";
import { todayUtcDateKey } from "../../src/repositories/daily-usage-repo.js";
import type { SignInStepRepository } from "../../src/repositories/sign-in-step-repo.js";
import { SignInStepService } from "../../src/services/sign-in-step-service.js";
import { AccountStatus } from "../../src/types/account.js";
import { AuthDbCollection, MongoDbDatabase } from "../../src/types/mongo.js";
import { OAuthProviderName } from "../../src/types/oauth.js";
import { readConfirmationToken } from "../helpers/confirmation-page.js";
import { FakeOAuthClient } from "../helpers/fake-oauth-client.js";
import { createTestApp, type TestContext } from "../helpers/setup.js";

const READER_USER_IDS: string[] = [];
const identity = { providerUserId: "secret-id", providerUsername: "secret-name", email: null };

describe("sign-in step counts", () => {
  let ctx: TestContext;

  before(async () => {
    ctx = await createTestApp({
      configOverrides: { SERVER_FAILURES_READER_USER_IDS: READER_USER_IDS },
      githubClient: new FakeOAuthClient(identity),
    });
  });

  after(() => ctx.cleanup());

  async function startSignIn() {
    const init = await ctx.app.inject({
      method: "POST",
      url: "/auth/github/init",
      headers: { "x-sesori-session-token": randomBytes(32).toString("hex") },
      payload: { clientType: OAuthClientType.AppMacOS },
    });
    const state = new URL(init.json<{ authUrl: string }>().authUrl).searchParams.get("state");
    const showPage = () => ctx.app.inject({ method: "GET", url: `/auth/github/callback?code=c&state=${state}` });
    const confirm = (page: { body: string }) =>
      ctx.app.inject({
        method: "POST",
        url: "/auth/github/callback/confirm",
        payload: { state, action: "confirm", confirmationToken: readConfirmationToken(page.body) },
      });
    return { showPage, confirm };
  }

  it("counts the page and the confirmation once per sign-in, with only the allowed fields", async () => {
    const { showPage, confirm } = await startSignIn();

    const page = await showPage();
    assert.match(page.body, /Confirm Sesori sign-in/);
    await showPage(); // a reload
    assert.match((await confirm(page)).body, /Sign-in confirmed/);
    await confirm(page); // a second press
    await ctx.signInStepService.drain();

    const collection = ctx.dbAccessor.getCollection<SignInStepDocument>(
      MongoDbDatabase.Auth,
      AuthDbCollection.SignInSteps,
    );
    const stored = await collection.find().toArray();
    assert.ok(stored.every((entry) => signInStepDocumentSchema.strict().safeParse(entry).success));
    assert.ok(!JSON.stringify(stored).includes("secret"));

    const reader = await ctx.createUser();
    READER_USER_IDS.push(reader.userId);
    const read = (accessToken: string) =>
      ctx.app.inject({
        method: "GET",
        url: "/auth/sign-in-steps",
        headers: { authorization: `Bearer ${accessToken}` },
      });
    const { steps } = (await read(reader.accessToken)).json<{ steps: { step: SignInStep }[] }>();
    const common = {
      day: todayUtcDateKey(),
      provider: OAuthProviderName.Github,
      origin: SignInOrigin.Desktop,
      account: AccountStatus.Created,
      count: 1,
    };
    assert.deepEqual(
      steps.sort((a, b) => a.step.localeCompare(b.step)),
      [
        { ...common, step: SignInStep.ConfirmPageShown },
        { ...common, step: SignInStep.Confirmed },
      ],
    );
    assert.equal((await read((await ctx.createUser()).accessToken)).statusCode, 403);
    assert.equal((await ctx.app.inject({ method: "GET", url: "/auth/sign-in-steps" })).statusCode, 401);

    const ttl = (await collection.indexes()).find((index) => indexKeyMatches(index.key, { day: 1 }));
    assert.equal(ttl?.expireAfterSeconds, 2_592_000);
  });

  it("counts a return from the provider that arrives twice at once as one page of one new account", async () => {
    await ctx.dbAccessor.getDb(MongoDbDatabase.Auth).collection(AuthDbCollection.SignInSteps).deleteMany({});
    identity.providerUserId = "another-id";
    const { showPage, confirm } = await startSignIn();

    const pages = await Promise.all([showPage(), showPage()]);
    assert.ok(pages.every((page) => page.body.includes("Confirm Sesori sign-in")));
    assert.match((await confirm(pages[0])).body, /Sign-in confirmed/);
    await ctx.signInStepService.drain();

    const counts = (await ctx.signInStepService.list()).map(({ step, count }) => ({ step, count }));
    assert.deepEqual(
      counts.sort((a, b) => a.step.localeCompare(b.step)),
      [
        { step: SignInStep.ConfirmPageShown, count: 1 },
        { step: SignInStep.Confirmed, count: 1 },
      ],
    );
    const accounts = new Set((await ctx.signInStepService.list()).map(({ account }) => account));
    assert.equal(accounts.size, 1);
  });

  it("logs only the error's type when a write fails", async (t) => {
    const logged = t.mock.method(console, "error", () => undefined);
    const service = new SignInStepService({
      signInStepRepo: {
        increment: async () => {
          throw new Error("secret write detail");
        },
      } as unknown as SignInStepRepository,
    });
    service.record({
      step: SignInStep.Confirmed,
      provider: OAuthProviderName.Apple,
      clientType: undefined,
      account: AccountStatus.Existing,
    });
    await service.drain();

    assert.deepEqual(
      logged.mock.calls.map((call) => call.arguments),
      [["[SignInSteps] write failed", { errorType: "Error" }]],
    );
  });
});

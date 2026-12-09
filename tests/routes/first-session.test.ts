import { describe, it, before, after, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTestApp, type TestContext } from "../helpers/setup.js";
import { ActivationService } from "../../src/services/activation-service.js";
import { ActivationStateRepository } from "../../src/repositories/activation-state-repo.js";
import { BridgeRepository } from "../../src/repositories/bridge-repo.js";

describe("POST /sessions/first-session", () => {
  let ctx: TestContext;
  let activationStateRepo: ActivationStateRepository;
  let bridgeRepo: BridgeRepository;

  before(async () => {
    ctx = await createTestApp();
    activationStateRepo = new ActivationStateRepository(ctx.dbAccessor);
    bridgeRepo = new BridgeRepository(ctx.dbAccessor);
  });

  after(async () => {
    await ctx.cleanup();
  });

  afterEach(() => {
    mock.restoreAll();
  });

  async function post(args: { accessToken: string | null; body: unknown }) {
    return ctx.app.inject({
      method: "POST",
      url: "/sessions/first-session",
      headers: {
        ...(args.accessToken ? { authorization: `Bearer ${args.accessToken}` } : {}),
        "content-type": "application/json",
      },
      payload: JSON.stringify(args.body),
    });
  }

  it("records the first-session milestone and the bridge's first session", async () => {
    const user = await ctx.createUser();
    const bridge = await bridgeRepo.register({ userId: user.userId, name: "Desk", platform: "macos", hostKey: null });

    const res = await post({ accessToken: user.accessToken, body: { bridgeId: bridge.bridgeId } });

    assert.equal(res.statusCode, 204);
    assert.ok((await activationStateRepo.findByUserId(user.userId))?.firstSessionAt);
    assert.ok((await bridgeRepo.findById(bridge.bridgeId))?.firstSessionAt);
  });

  it("records the milestone without a bridge id", async () => {
    const user = await ctx.createUser();
    const other = await ctx.createUser();

    assert.equal((await post({ accessToken: user.accessToken, body: {} })).statusCode, 204);
    assert.equal((await post({ accessToken: other.accessToken, body: { bridgeId: null } })).statusCode, 204);

    assert.ok((await activationStateRepo.findByUserId(user.userId))?.firstSessionAt);
    assert.ok((await activationStateRepo.findByUserId(other.userId))?.firstSessionAt);
  });

  it("keeps the earliest time when called again", async () => {
    const user = await ctx.createUser();

    assert.equal((await post({ accessToken: user.accessToken, body: { bridgeId: null } })).statusCode, 204);
    const first = (await activationStateRepo.findByUserId(user.userId))?.firstSessionAt;
    assert.ok(first);

    assert.equal((await post({ accessToken: user.accessToken, body: { bridgeId: null } })).statusCode, 204);
    const second = (await activationStateRepo.findByUserId(user.userId))?.firstSessionAt;
    assert.deepEqual(second, first);
  });

  it("does not attribute the first session to another user's bridge", async () => {
    const user = await ctx.createUser();
    const owner = await ctx.createUser();
    const bridge = await bridgeRepo.register({ userId: owner.userId, name: "Other", platform: "linux", hostKey: null });

    const res = await post({ accessToken: user.accessToken, body: { bridgeId: bridge.bridgeId } });

    assert.equal(res.statusCode, 204);
    assert.equal((await bridgeRepo.findById(bridge.bridgeId))?.firstSessionAt, undefined);
  });

  it("returns 400 for a malformed bridge id and records nothing", async () => {
    const user = await ctx.createUser();

    const res = await post({ accessToken: user.accessToken, body: { bridgeId: "not-a-bridge-id" } });

    assert.equal(res.statusCode, 400);
    assert.equal(res.json<{ error: string }>().error, "bad_request");
    assert.equal((await activationStateRepo.findByUserId(user.userId))?.firstSessionAt ?? null, null);
  });

  it("returns 401 without an Authorization header", async () => {
    const res = await post({ accessToken: null, body: { bridgeId: null } });

    assert.equal(res.statusCode, 401);
  });

  it("returns 500 when recording fails, so the bridge retries", async () => {
    const user = await ctx.createUser();
    mock.method(ActivationService.prototype, "recordFirstSession", async () => {
      throw new Error("activation unavailable");
    });

    const res = await post({ accessToken: user.accessToken, body: { bridgeId: null } });

    assert.equal(res.statusCode, 500);
  });
});

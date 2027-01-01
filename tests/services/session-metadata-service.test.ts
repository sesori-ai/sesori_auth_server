import assert from "node:assert/strict";
import { inspect } from "node:util";
import { describe, it } from "node:test";
import type { OpenAIClient } from "../../src/clients/openai-client.js";
import { InternalServerError } from "../../src/lib/errors.js";
import type { DailyUsageRepository } from "../../src/repositories/daily-usage-repo.js";
import { SessionMetadataService } from "../../src/services/session-metadata-service.js";

describe("SessionMetadataService failures", () => {
  for (const { answer, kind } of [
    { answer: "marker, not JSON", kind: "not the expected JSON" },
    { answer: '{"title":"marker"}', kind: "not the expected JSON" },
    { answer: '{"title":"marker","branchName":"","worktreeName":"marker"}', kind: "a field is empty" },
    {
      answer: '{"title":"Fine","branchName":"marker..","worktreeName":"marker..x"}',
      kind: "a branch or worktree name has no usable characters",
    },
  ]) {
    it(`names only the kind of problem for ${answer}`, async () => {
      const service = new SessionMetadataService({
        openai: { chatCompletion: async () => answer } as unknown as OpenAIClient,
        dailyUsageRepo: {
          incrementMetadataRequestCount: async () => ({ previousCount: 0 }),
        } as unknown as DailyUsageRepository,
        model: "test-model",
      });

      await assert.rejects(service.generateMetadata({ userId: "user", firstMessage: "Hello" }), (error) => {
        assert.ok(error instanceof InternalServerError);
        assert.equal(error.debugMessage, `Unusable metadata answer: ${kind}`);
        assert.equal(inspect(error, { depth: null }).includes("marker"), false);
        return true;
      });
    });
  }

  for (const { failure, status } of [
    { failure: Object.assign(new Error("400 marker"), { status: 400, error: { message: "marker" } }), status: "400" },
    { failure: new Error("marker"), status: "none" },
  ]) {
    it(`names only the provider's status (${status}) when the request fails`, async () => {
      const service = new SessionMetadataService({
        openai: { chatCompletion: async () => Promise.reject(failure) } as unknown as OpenAIClient,
        dailyUsageRepo: {
          incrementMetadataRequestCount: async () => ({ previousCount: 0 }),
        } as unknown as DailyUsageRepository,
        model: "test-model",
      });

      await assert.rejects(service.generateMetadata({ userId: "user", firstMessage: "Hello" }), (error) => {
        assert.ok(error instanceof InternalServerError);
        assert.equal(error.debugMessage, `Session metadata completion failed (status ${status})`);
        assert.equal(inspect(error, { depth: null }).includes("marker"), false);
        return true;
      });
    });
  }
});

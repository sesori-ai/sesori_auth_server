import { describe, it, before, after, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import OpenAI from "openai";
import { Transcriptions } from "openai/resources/audio/transcriptions";
import { ObjectId } from "mongodb";
import { createTestApp, type TestContext } from "../helpers/setup.js";
import { OpenAIClient } from "../../src/clients/openai-client.js";
import { VoiceService } from "../../src/services/voice-service.js";
import { BadGatewayError } from "../../src/lib/errors.js";
import { todayUtcDateKey, DailyUsageRepository } from "../../src/repositories/daily-usage-repo.js";
import type { DailyUsage } from "../../src/models/documents.js";
import { MongoDbDatabase, AuthDbCollection } from "../../src/types/mongo.js";

const BOUNDARY = "----TestBoundary9876543210";
const PROJECT_KEY = `prj_v1_${"A".repeat(43)}`;
const OTHER_PROJECT_KEY = `prj_v1_${"B".repeat(43)}`;

function buildMultipartPayload(args: {
  fieldName: string;
  filename: string;
  content: Buffer;
  contentType: string;
  fields?: { name: string; value: string }[];
  fieldsFirst?: boolean;
}): {
  body: Buffer;
  contentType: string;
} {
  const fieldParts = (args.fields ?? []).map((field) =>
    Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${field.name}"\r\n\r\n${field.value}\r\n`),
  );
  const filePart = Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\n` +
        `Content-Disposition: form-data; name="${args.fieldName}"; filename="${args.filename}"\r\n` +
        `Content-Type: ${args.contentType}\r\n\r\n`,
    ),
    args.content,
    Buffer.from("\r\n"),
  ]);
  const ordered = args.fieldsFirst ? [...fieldParts, filePart] : [filePart, ...fieldParts];

  return {
    body: Buffer.concat([...ordered, Buffer.from(`--${BOUNDARY}--\r\n`)]),
    contentType: `multipart/form-data; boundary=${BOUNDARY}`,
  };
}

describe("POST /voice/transcribe", () => {
  let ctx: TestContext;

  before(async () => {
    ctx = await createTestApp();
  });

  after(async () => {
    await ctx.cleanup();
  });

  afterEach(() => {
    mock.restoreAll();
  });

  it("returns 401 when called without authentication", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
    });

    assert.equal(res.statusCode, 401);
  });

  it("returns 400 when no file is attached", async () => {
    const user = await ctx.createUser();

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({}),
    });

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: "bad_request", retryable: false });
  });

  it("returns 400 when the audio file is empty", async () => {
    const user = await ctx.createUser();
    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "empty.m4a",
      content: Buffer.alloc(0),
      contentType: "audio/m4a",
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: "bad_request", retryable: false });
  });

  it("returns 400 when the audio MIME type is not supported", async () => {
    const user = await ctx.createUser();
    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "file.mp4",
      content: Buffer.from("fake-video-data"),
      contentType: "video/mp4",
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: "bad_request", retryable: false });
  });

  it("preserves the framework 413 when the audio file exceeds the size limit", async () => {
    const user = await ctx.createUser();
    mock.method(OpenAIClient.prototype, "transcribe", async () => ({ text: "unused", durationSeconds: 1 }));

    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "too-large.m4a",
      content: Buffer.alloc(25 * 1024 * 1024 + 1024, 1),
      contentType: "audio/m4a",
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 413);
    assert.equal(res.json<{ retryable?: boolean }>().retryable, false);
  });

  it("rejects an unknown __proto__ multipart field instead of silently dropping it", async () => {
    const user = await ctx.createUser();
    mock.method(OpenAIClient.prototype, "transcribe", async () => ({ text: "unused", durationSeconds: 1 }));

    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "test.m4a",
      content: Buffer.from("fake-audio-data-for-testing"),
      contentType: "audio/m4a",
      fields: [{ name: "__proto__", value: "polluted" }],
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: "bad_request", retryable: false });
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it("rejects an unexpected extra file part without stalling the request", async () => {
    const user = await ctx.createUser();
    mock.method(OpenAIClient.prototype, "transcribe", async () => ({ text: "unused", durationSeconds: 1 }));

    const filePart = (name: string) =>
      Buffer.concat([
        Buffer.from(
          `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"; filename="f.m4a"\r\n` +
            `Content-Type: audio/m4a\r\n\r\n`,
        ),
        Buffer.from("fake-audio-data-for-testing"),
        Buffer.from("\r\n"),
      ]);

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
      },
      payload: Buffer.concat([filePart("audio"), filePart("extra"), Buffer.from(`--${BOUNDARY}--\r\n`)]),
    });

    assert.equal(res.statusCode, 400, "an unexpected extra file part must be a bounded 400");
    assert.equal(res.json<{ retryable?: boolean }>().retryable, false);
  });

  it("returns transcribed text and dailySecondsRemaining on success", async () => {
    const user = await ctx.createUser();

    mock.method(OpenAIClient.prototype, "transcribe", async () => ({
      text: "Hello world, this is a test.",
      durationSeconds: 10,
    }));

    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "test.m4a",
      content: Buffer.from("fake-audio-data-for-testing"),
      contentType: "audio/m4a",
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 200);
    const json = res.json();
    assert.equal(json.text, "Hello world, this is a test.");
    assert.equal(typeof json.dailySecondsRemaining, "number");
    // Default limit is 3600s; 10s used → 3590s remaining.
    assert.equal(json.dailySecondsRemaining, 3590);
  });

  it("marks the transcribe route rate limit as retryable", async () => {
    const user = await ctx.createUser();
    mock.method(OpenAIClient.prototype, "transcribe", async () => ({ text: "ok", durationSeconds: 1 }));
    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "test.m4a",
      content: Buffer.from("fake-audio-data-for-testing"),
      contentType: "audio/m4a",
    });

    for (let requestNumber = 1; requestNumber <= 10; requestNumber++) {
      const response = await ctx.app.inject({
        method: "POST",
        url: "/voice/transcribe",
        remoteAddress: "203.0.113.10",
        headers: {
          authorization: `Bearer ${user.accessToken}`,
          "content-type": contentType,
        },
        payload: body,
      });
      assert.equal(response.statusCode, 200, `request ${requestNumber}`);
    }

    const limited = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      remoteAddress: "203.0.113.10",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    assert.equal(limited.statusCode, 429);
    assert.match(limited.json<{ error: string }>().error, /^Rate limit exceeded, retry in /);
    assert.equal(limited.json<{ retryable?: boolean }>().retryable, true);
    assert.equal(typeof limited.headers["retry-after"], "string");
  });

  it("transcribes the same with a 1.16 projectKey, before or after the audio part, and without one", async () => {
    const user = await ctx.createUser();
    let captured: object | undefined;
    mock.method(OpenAIClient.prototype, "transcribe", async (request: object) => {
      captured = request;
      return { text: "Hello world.", durationSeconds: 3 };
    });

    const projectKeyField = [{ name: "projectKey", value: PROJECT_KEY }];
    for (const { fields, fieldsFirst } of [
      { fields: projectKeyField, fieldsFirst: true },
      { fields: projectKeyField, fieldsFirst: false },
      { fields: [], fieldsFirst: false },
    ]) {
      captured = undefined;
      const { body, contentType } = buildMultipartPayload({
        fieldName: "audio",
        filename: "test.m4a",
        content: Buffer.from("fake-audio-data-for-testing"),
        contentType: "audio/m4a",
        fields,
        fieldsFirst,
      });

      const res = await ctx.app.inject({
        method: "POST",
        url: "/voice/transcribe",
        headers: {
          authorization: `Bearer ${user.accessToken}`,
          "content-type": contentType,
        },
        payload: body,
      });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(Object.keys(captured ?? {}).sort(), ["audio", "filename", "languages", "mimeType", "signal"]);
    }
  });

  it("returns 400 for malformed, duplicated, or unknown multipart text fields", async () => {
    const user = await ctx.createUser();
    mock.method(OpenAIClient.prototype, "transcribe", async () => ({ text: "unused", durationSeconds: 1 }));

    const invalidFieldSets = [
      [{ name: "projectKey", value: "prj_v1_short" }],
      [
        { name: "projectKey", value: PROJECT_KEY },
        { name: "projectKey", value: OTHER_PROJECT_KEY },
      ],
      [{ name: "unexpected", value: "value" }],
    ];

    for (const fields of invalidFieldSets) {
      const { body, contentType } = buildMultipartPayload({
        fieldName: "audio",
        filename: "test.m4a",
        content: Buffer.from("fake-audio-data-for-testing"),
        contentType: "audio/m4a",
        fields,
      });

      const res = await ctx.app.inject({
        method: "POST",
        url: "/voice/transcribe",
        headers: {
          authorization: `Bearer ${user.accessToken}`,
          "content-type": contentType,
        },
        payload: body,
      });

      assert.equal(res.statusCode, 400, JSON.stringify(fields));
      assert.equal(res.json<{ retryable?: boolean }>().retryable, false);
    }
  });

  it("returns 500 when OpenAI returns empty text", async () => {
    const user = await ctx.createUser();

    mock.method(OpenAIClient.prototype, "transcribe", async () => ({
      text: "",
      durationSeconds: 0,
    }));

    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "test.m4a",
      content: Buffer.from("fake-audio-data-for-testing"),
      contentType: "audio/m4a",
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.json(), { error: "internal_server_error", retryable: false });
  });

  it("preserves original status code when service throws an ApiError subclass", async () => {
    const user = await ctx.createUser();

    mock.method(VoiceService.prototype, "transcribe", async () => {
      throw new BadGatewayError({ debugMessage: "Upstream provider unavailable" });
    });

    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "test.m4a",
      content: Buffer.from("fake-audio-data-for-testing"),
      contentType: "audio/m4a",
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 502);
    assert.deepEqual(res.json(), { error: "bad_gateway" });
  });

  it("returns 500 when OpenAI throws an error", async () => {
    const user = await ctx.createUser();

    mock.method(OpenAIClient.prototype, "transcribe", async () => {
      throw new Error("OpenAI API rate limit exceeded");
    });

    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "test.m4a",
      content: Buffer.from("fake-audio-data-for-testing"),
      contentType: "audio/m4a",
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.json(), { error: "internal_server_error", retryable: false });
  });

  it("passes the phone's languages to the provider and writes them nowhere, on success or failure", async () => {
    const user = await ctx.createUser();
    const logged: string[] = [];
    for (const method of ["log", "info", "warn", "error"] as const) {
      mock.method(console, method, (...args: unknown[]) => {
        logged.push(inspect(args, { depth: null }));
      });
    }
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      mock.method(stream, "write", (chunk: string | Uint8Array) => {
        logged.push(String(chunk));
        return write(chunk);
      });
    }

    const sentLanguages: unknown[] = [];
    let failure: Error | null = null;
    mock.method(Transcriptions.prototype, "create", async (providerRequest: { languages: string[] }) => {
      sentLanguages.push(providerRequest.languages);
      if (failure) {
        throw failure;
      }
      return { text: "ok", languages: [{ code: "uk" }] };
    });
    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "test.m4a",
      content: Buffer.from("fake-audio-data-for-testing"),
      contentType: "audio/m4a",
    });
    const header = "uk-UA,xx-SECRET";
    const post = () =>
      ctx.app.inject({
        method: "POST",
        url: "/voice/transcribe",
        headers: {
          authorization: `Bearer ${user.accessToken}`,
          "content-type": contentType,
          "accept-language": header,
        },
        payload: body,
      });

    const statuses = [(await post()).statusCode];
    for (const status of [400, 401, 500]) {
      const error = { message: "Unsupported value 'uk'", param: "languages[1]" };
      const headers = new Headers({ "content-language": "uk" });
      failure = OpenAI.APIError.generate(status, { error }, undefined, headers);
      const res = await post();
      assert.doesNotMatch(res.body, /\buk\b|uk-UA|SECRET/);
      statuses.push(res.statusCode);
    }
    mock.restoreAll();

    assert.deepEqual(statuses, [200, 400, 500, 503]);
    const both = ["en", "uk"];
    // Only the 400 is tried again, once, in English.
    assert.deepEqual(sentLanguages, [both, both, ["en"], both, both]);
    const output = logged.join("\n");
    assert.match(output, /text withheld/);
    assert.doesNotMatch(output, /\buk\b|uk-UA|SECRET/);
    for (const collection of await ctx.dbAccessor.getDb(MongoDbDatabase.Auth).collections()) {
      const stored = JSON.stringify(await collection.find().toArray());
      assert.doesNotMatch(stored, /"uk"|uk-UA|SECRET/, collection.collectionName);
    }
  });

  it("returns 429 when daily transcription quota is exceeded", async () => {
    const user = await ctx.createUser();
    const userId = new ObjectId(user.userId);

    await ctx.dbAccessor.getCollection<DailyUsage>(MongoDbDatabase.Auth, AuthDbCollection.DailyUsage).insertOne({
      _id: new ObjectId(),
      userId,
      date: todayUtcDateKey(),
      transcriptionSeconds: 3600,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    mock.method(OpenAIClient.prototype, "transcribe", async () => ({
      text: "Should not reach here.",
      durationSeconds: 5,
    }));

    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "test.m4a",
      content: Buffer.from("fake-audio-data-for-testing"),
      contentType: "audio/m4a",
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 429);
    assert.deepEqual(res.json(), {
      error: "quota_exceeded",
      service: "transcription",
      retryable: false,
    });
  });

  it("returns 200 even if usage recording fails (soft-fail)", async () => {
    const user = await ctx.createUser();

    mock.method(OpenAIClient.prototype, "transcribe", async () => ({
      text: "Transcription succeeded.",
      durationSeconds: 15,
    }));

    // Patch the instance method on the prototype. Note: this verifies the soft-fail
    // path in VoiceService — if incrementTranscriptionSeconds throws, the route still
    // returns 200 with an estimated remaining value (limit - usedSeconds - durationSeconds).
    mock.method(DailyUsageRepository.prototype, "incrementTranscriptionSeconds", async () => {
      throw new Error("MongoDB connection lost");
    });

    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "test.m4a",
      content: Buffer.from("fake-audio-data-for-testing"),
      contentType: "audio/m4a",
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.json().text, "Transcription succeeded.");
    // Fallback: limit(3600) - usedSeconds(0) - durationSeconds(15) = 3585.
    assert.equal(res.json().dailySecondsRemaining, 3585);
  });

  it("tracks usage in the database after successful transcription", async () => {
    const user = await ctx.createUser();
    const userId = new ObjectId(user.userId);

    mock.method(OpenAIClient.prototype, "transcribe", async () => ({
      text: "Tracked transcription.",
      durationSeconds: 42.5,
    }));

    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "test.m4a",
      content: Buffer.from("fake-audio-data-for-testing"),
      contentType: "audio/m4a",
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 200);

    const usageDoc = await ctx.dbAccessor
      .getCollection<DailyUsage>(MongoDbDatabase.Auth, AuthDbCollection.DailyUsage)
      .findOne({
        userId,
        date: todayUtcDateKey(),
      });

    assert.ok(usageDoc, "Usage document should exist after transcription");
    assert.equal(usageDoc.transcriptionSeconds, 42.5);
    assert.equal(usageDoc.date, todayUtcDateKey(), "Date field should match today's UTC key");
  });

  it("accumulates usage across multiple transcriptions", async () => {
    const user = await ctx.createUser();
    const userId = new ObjectId(user.userId);

    mock.method(OpenAIClient.prototype, "transcribe", async () => ({
      text: "First transcription.",
      durationSeconds: 100,
    }));

    const payload = buildMultipartPayload({
      fieldName: "audio",
      filename: "test.m4a",
      content: Buffer.from("fake-audio-data-for-testing"),
      contentType: "audio/m4a",
    });

    const headers = {
      authorization: `Bearer ${user.accessToken}`,
      "content-type": payload.contentType,
    };

    const res1 = await ctx.app.inject({ method: "POST", url: "/voice/transcribe", headers, payload: payload.body });
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.json().dailySecondsRemaining, 3500);

    const res2 = await ctx.app.inject({ method: "POST", url: "/voice/transcribe", headers, payload: payload.body });
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.json().dailySecondsRemaining, 3400);

    const usageDoc = await ctx.dbAccessor
      .getCollection<DailyUsage>(MongoDbDatabase.Auth, AuthDbCollection.DailyUsage)
      .findOne({
        userId,
        date: todayUtcDateKey(),
      });
    assert.ok(usageDoc);
    assert.equal(usageDoc.transcriptionSeconds, 200);
  });

  it("allows transcription when under quota but near limit", async () => {
    const user = await ctx.createUser();
    const userId = new ObjectId(user.userId);

    await ctx.dbAccessor.getCollection<DailyUsage>(MongoDbDatabase.Auth, AuthDbCollection.DailyUsage).insertOne({
      _id: new ObjectId(),
      userId,
      date: todayUtcDateKey(),
      transcriptionSeconds: 3590,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    mock.method(OpenAIClient.prototype, "transcribe", async () => ({
      text: "Allowed near limit.",
      durationSeconds: 30,
    }));

    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "test.m4a",
      content: Buffer.from("fake-audio-data-for-testing"),
      contentType: "audio/m4a",
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.json().dailySecondsRemaining, 0);
  });

  it("allows transcription when usedSeconds is just below the limit (>= boundary)", async () => {
    const user = await ctx.createUser();
    const userId = new ObjectId(user.userId);

    // Pre-populate with 3599s: usedSeconds(3599) < limit(3600) → pre-check passes.
    // After 1s transcription: newTotal = 3600, remainingSeconds = 0.
    await ctx.dbAccessor.getCollection<DailyUsage>(MongoDbDatabase.Auth, AuthDbCollection.DailyUsage).insertOne({
      _id: new ObjectId(),
      userId,
      date: todayUtcDateKey(),
      transcriptionSeconds: 3599,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    mock.method(OpenAIClient.prototype, "transcribe", async () => ({
      text: "Boundary transcription.",
      durationSeconds: 1,
    }));

    const { body, contentType } = buildMultipartPayload({
      fieldName: "audio",
      filename: "test.m4a",
      content: Buffer.from("fake-audio-data-for-testing"),
      contentType: "audio/m4a",
    });

    const res = await ctx.app.inject({
      method: "POST",
      url: "/voice/transcribe",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        "content-type": contentType,
      },
      payload: body,
    });

    // usedSeconds(3599) < limit(3600): pre-check passes (check is >=, not >).
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().dailySecondsRemaining, 0);
  });
});

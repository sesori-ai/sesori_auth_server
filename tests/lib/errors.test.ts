import assert from "node:assert/strict";
import { inspect } from "node:util";
import { describe, it } from "node:test";
import { MongoServerError } from "mongodb";
import OpenAI from "openai";
import { safeErrorDetails } from "../../src/lib/errors.js";

const ID = "65f000000000000000000abc";

function duplicateKeyError(): MongoServerError {
  return new MongoServerError({
    message: `E11000 duplicate key error collection: auth.users index: userId_1 dup key: { userId: ObjectId('${ID}') }`,
    code: 11000,
    keyPattern: { userId: 1 },
    keyValue: { userId: ID },
  });
}

describe("safeErrorDetails", () => {
  it("keeps the type, code and stack frames of a duplicate-key error and nothing else", () => {
    const error = duplicateKeyError();
    assert.ok(inspect(error).includes(ID));

    const details = safeErrorDetails({ error });

    assert.equal(inspect(details, { depth: null }).includes(ID), false);
    assert.equal(details.errorType, "MongoServerError");
    assert.equal(details.code, 11000);
    assert.ok(details.frames.length > 0);
    assert.ok(details.frames.every((frame) => frame.startsWith("at ")));
    assert.ok(details.frames[0]?.includes("duplicateKeyError"));
    assert.deepEqual(Object.keys(details).sort(), ["code", "errorType", "frames"]);
  });

  it("drops a message that looks like stack frames, and all frames once the message changed", () => {
    const error = new Error(`failed\n    at ${ID} (file.ts:1:1)`);
    assert.equal(safeErrorDetails({ error }).frames.join().includes(ID), false);
    assert.ok(safeErrorDetails({ error }).frames.length > 0);

    error.message = "changed";
    assert.deepEqual(safeErrorDetails({ error }), { errorType: "Error", frames: [] });
  });

  it("drops a message of several lines, a cause and the errors of an AggregateError", () => {
    const inner = new Error(`inner ${ID}`);
    for (const error of [
      new Error(`first ${ID}\nsecond ${ID}\n\n    third ${ID}`),
      new Error("outer", { cause: inner }),
      new AggregateError([inner, duplicateKeyError()], `several ${ID}`, { cause: inner }),
    ]) {
      const details = safeErrorDetails({ error });

      assert.ok(inspect(error, { depth: null }).includes(ID));
      assert.equal(inspect(details, { depth: null }).includes(ID), false);
      assert.deepEqual(Object.keys(details).sort(), ["errorType", "frames"]);
      assert.ok(details.frames.length > 0);
    }
  });

  it("names the class of an error that keeps the default name", () => {
    const error = new OpenAI.RateLimitError(429, undefined, "slow down", new Headers());
    assert.equal(safeErrorDetails({ error }).errorType, "RateLimitError");
  });

  it("says nothing of a thrown value that is no error", () => {
    assert.deepEqual(safeErrorDetails({ error: { userId: ID } }), { errorType: "UnknownError", frames: [] });
  });
});

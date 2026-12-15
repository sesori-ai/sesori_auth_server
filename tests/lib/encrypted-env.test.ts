import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseSopsDotenv } from "../../src/lib/encrypted-env.js";

describe("parseSopsDotenv", () => {
  it("keeps each value raw after the first '=', including '#', '=' and escaped newlines", () => {
    const text = "# comment\nA=1\n\nB=pa#ss word=x\nPEM=-----BEGIN-----\\nabc\\n-----END-----\n";
    assert.deepEqual(parseSopsDotenv({ text }), [
      ["A", "1"],
      ["B", "pa#ss word=x"],
      ["PEM", "-----BEGIN-----\\nabc\\n-----END-----"],
    ]);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadEncryptedEnv, parseSopsDotenv } from "../../src/lib/encrypted-env.js";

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

describe("loadEncryptedEnv", () => {
  it("decrypts nothing unless DECRYPT_ENV_FILE opts in", () => {
    const env: NodeJS.ProcessEnv = { A: "1" };
    loadEncryptedEnv({ env });
    assert.deepEqual(env, { A: "1" });
  });

  it("fails when DECRYPT_ENV_FILE is set and the file can't be decrypted", () => {
    const env: NodeJS.ProcessEnv = { DECRYPT_ENV_FILE: "env/app/does-not-exist.env" };
    assert.throws(() => loadEncryptedEnv({ env }));
  });
});

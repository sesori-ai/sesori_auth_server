import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Decrypter, generateX25519Identity, identityToRecipient } from "age-encryption";
import {
  applySopsEntries,
  EnvDupResult,
  loadEncryptedEnv,
  logEnvDupCheck,
  logEnvExport,
  parseSopsDotenv,
} from "../../src/lib/encrypted-env.js";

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

describe("logEnvDupCheck", () => {
  it("logs one result per SOPS key and never a value", () => {
    const lines: string[] = [];
    logEnvDupCheck({
      plain: { SAME: "fake-same", DIFF: "fake-plain-diff", PLAIN_ONLY: "fake-plain-only", UNRELATED: "fake-unrelated" },
      sops: [
        ["SAME", "fake-same"],
        ["DIFF", "fake-sops-diff-longer"],
        ["SOPS_ONLY", "fake-sops-only"],
        ["PLAIN_ONLY", ""],
      ],
      log: (line) => lines.push(line),
    });
    assert.deepEqual(lines, [
      `env-dup-check SAME ${EnvDupResult.match}`,
      `env-dup-check DIFF ${EnvDupResult.differs}`,
      `env-dup-check SOPS_ONLY ${EnvDupResult.onlyInSops}`,
      `env-dup-check PLAIN_ONLY ${EnvDupResult.onlyInPlain}`,
    ]);
    assert.ok(lines.every((line) => !line.includes("fake-")));
  });

  it("still applies the SOPS values when the logger always throws", () => {
    const env: NodeJS.ProcessEnv = { SAME: "fake-plain" };
    applySopsEntries({
      env,
      entries: [
        ["SAME", "fake-sops"],
        ["SOPS_ONLY", "fake-sops-only"],
      ],
      log: () => {
        throw new Error("log failed");
      },
    });
    assert.deepEqual(env, { SAME: "fake-plain", SOPS_ONLY: "fake-sops-only" });
  });
});

describe("logEnvExport", () => {
  it("logs an age ciphertext of the exact plain value for differing and plain-only keys only", async () => {
    const identity = await generateX25519Identity();
    const plain = {
      SAME: "fake-same",
      DIFF: "fake-plain-diff=x #y\nz",
      PLAIN_ONLY: "fake-plain-only",
      ALLOWED_REDIRECT_URIS: "fake-redirect",
      ACTIVATION_REMINDERS_ENABLED: "fake-reminders",
    };
    const lines: string[] = [];
    await logEnvExport({
      plain,
      sops: [
        ["SAME", "fake-same"],
        ["DIFF", "fake-sops-diff"],
        ["SOPS_ONLY", "fake-sops-only"],
        ["PLAIN_ONLY", ""],
        ["ALLOWED_REDIRECT_URIS", "fake-redirect-sops"],
        ["ACTIVATION_REMINDERS_ENABLED", ""],
      ],
      recipient: await identityToRecipient(identity),
      log: (line) => lines.push(line),
    });

    assert.deepEqual(
      lines.map((line) => line.split(" ").slice(0, 2).join(" ")),
      ["env-export DIFF", "env-export PLAIN_ONLY"],
    );
    assert.ok(lines.every((line) => !line.includes("fake-") && line.split(" ").length === 3));
    const decrypter = new Decrypter();
    decrypter.addIdentity(identity);
    const decrypted = await Promise.all(
      lines.map((line) => decrypter.decrypt(Buffer.from(line.split(" ")[2] ?? "", "base64"), "text")),
    );
    assert.deepEqual(decrypted, [plain.DIFF, plain.PLAIN_ONLY]);
  });

  it("logs only a fallback line when encryption fails", async () => {
    const lines: string[] = [];
    await logEnvExport({
      plain: { DIFF: "fake-plain" },
      sops: [["DIFF", "fake-sops"]],
      recipient: "not-a-recipient",
      log: (line) => lines.push(line),
    });
    assert.deepEqual(lines, ["env-export error"]);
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

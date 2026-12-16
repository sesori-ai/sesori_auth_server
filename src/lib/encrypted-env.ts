import { execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { Encrypter } from "age-encryption";

/**
 * The prod env lives encrypted in git. Only the deployed image opts in, by setting DECRYPT_ENV_FILE (Dockerfile), so
 * `npm run dev` and the tests never reach production by accident. When set, sops decrypts that file with SOPS_AGE_KEY
 * (deploys) or the developer's age key file, and startup fails without one. Variables already set (platform, shell)
 * still win.
 */
export function loadEncryptedEnv(args: { env: NodeJS.ProcessEnv }): void {
  const path = args.env.DECRYPT_ENV_FILE;
  if (!path) {
    return;
  }
  const decrypted = execFileSync("sops", ["decrypt", path], { stdio: ["ignore", "pipe", "inherit"] });
  applySopsEntries({ env: args.env, entries: parseSopsDotenv({ text: decrypted.toString("utf8") }), log: console.log });
}

/** Applies the decrypted entries without overriding variables that are already set. */
export function applySopsEntries(args: {
  env: NodeJS.ProcessEnv;
  entries: Array<[string, string]>;
  log: (line: string) => void;
}): void {
  // ponytail: temporary env-dup-check; remove once the duplicate DigitalOcean plain env vars are deleted.
  logEnvDupCheck({ plain: args.env, sops: args.entries, log: args.log });
  // ponytail: temporary env-export; remove with env-dup-check once the plain values are copied into SOPS.
  void logEnvExport({ plain: { ...args.env }, sops: args.entries, recipient: ENV_EXPORT_RECIPIENT, log: args.log });
  for (const [key, value] of args.entries) {
    args.env[key] ??= value;
  }
}

export const EnvDupResult = {
  match: "match",
  differs: "differs",
  onlyInSops: "only-in-sops",
  onlyInPlain: "only-in-plain",
} as const;
export type EnvDupResult = (typeof EnvDupResult)[keyof typeof EnvDupResult];

/**
 * Temporary: compares each SOPS key with the plain env value set before SOPS is applied, so the duplicate plain vars
 * can be deleted safely. Logs key names and results only, never values, and never fails startup.
 */
export function logEnvDupCheck(args: {
  plain: NodeJS.ProcessEnv;
  sops: Array<[string, string]>;
  log: (line: string) => void;
}): void {
  try {
    for (const [key, sopsValue] of args.sops) {
      args.log(`env-dup-check ${key} ${compareEnvValue({ plain: args.plain[key], sops: sopsValue })}`);
    }
  } catch {
    // The error could quote a value, so only the fact is logged.
    try {
      args.log("env-dup-check error");
    } catch {
      // ponytail: logging itself failed; the temporary check must never interrupt startup.
    }
  }
}

/** One-off age key held by the owner; only its private half can read the env-export lines. */
export const ENV_EXPORT_RECIPIENT = "age199e8qtn3mng9sr26esl007vxclcjan0rp3l6rslg4pqdwrquaugqmwxn49";

/** Already set in SOPS by hand, so their plain values aren't exported. */
const ENV_EXPORT_SKIPPED_KEYS: ReadonlySet<string> = new Set(["ALLOWED_REDIRECT_URIS", "ACTIVATION_REMINDERS_ENABLED"]);

/**
 * Temporary: for each SOPS key whose plain value is the one in use (differs, only-in-plain), logs
 * `env-export <KEY> <base64 age ciphertext>` so the owner can copy it into SOPS. Logs nothing else about values, never
 * changes the env, and never rejects.
 */
export async function logEnvExport(args: {
  plain: NodeJS.ProcessEnv;
  sops: Array<[string, string]>;
  recipient: string;
  log: (line: string) => void;
}): Promise<void> {
  try {
    const encrypter = new Encrypter();
    encrypter.addRecipient(args.recipient);
    for (const [key, sopsValue] of args.sops) {
      const plain = args.plain[key];
      if (!plain || ENV_EXPORT_SKIPPED_KEYS.has(key)) {
        continue;
      }
      const result = compareEnvValue({ plain, sops: sopsValue });
      if (result !== EnvDupResult.differs && result !== EnvDupResult.onlyInPlain) {
        continue;
      }
      const ciphertext = await encrypter.encrypt(plain);
      args.log(`env-export ${key} ${Buffer.from(ciphertext).toString("base64")}`);
    }
  } catch {
    // The error could quote a value, so only the fact is logged.
    try {
      args.log("env-export error");
    } catch {
      // ponytail: logging itself failed; the temporary export must never interrupt startup.
    }
  }
}

function compareEnvValue(args: { plain: string | undefined; sops: string }): EnvDupResult {
  const plain = args.plain ?? "";
  if (plain === "" && args.sops !== "") {
    return EnvDupResult.onlyInSops;
  }
  if (args.sops === "" && plain !== "") {
    return EnvDupResult.onlyInPlain;
  }
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(plain), digest(args.sops)) ? EnvDupResult.match : EnvDupResult.differs;
}

/**
 * Reads sops's dotenv output: one raw `KEY=value` per line, no quoting or inline comments, exactly what
 * `sops exec-env` hands a process. A general dotenv parser would cut a value at ` #`.
 */
export function parseSopsDotenv(args: { text: string }): Array<[string, string]> {
  return args.text
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("#") && line.includes("="))
    .map((line) => {
      const at = line.indexOf("=");
      return [line.slice(0, at), line.slice(at + 1)];
    });
}

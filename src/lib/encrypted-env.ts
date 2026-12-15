import { execFileSync } from "node:child_process";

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
  for (const [key, value] of parseSopsDotenv({ text: decrypted.toString("utf8") })) {
    args.env[key] ??= value;
  }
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

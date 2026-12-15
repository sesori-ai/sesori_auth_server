import { execFileSync } from "node:child_process";

/**
 * The prod env lives encrypted in git. At startup the server decrypts it with sops, which finds the key in
 * SOPS_AGE_KEY (deploys) or the developer's age key file, and startup fails without one. Variables already set
 * (platform, shell) still win.
 */
export function loadEncryptedEnv(args: { path: string; env: NodeJS.ProcessEnv }): void {
  const decrypted = execFileSync("sops", ["decrypt", args.path], { stdio: ["ignore", "pipe", "inherit"] });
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

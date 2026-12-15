import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const check = fileURLToPath(new URL("../../scripts/check-dynamic-cycles.mjs", import.meta.url));

it("rejects a cycle through await import() but allows a type-only return edge", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "dynamic-cycle-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const src = join(cwd, "src");
  mkdirSync(src);
  writeFileSync(join(src, "a.ts"), 'export type A = string;\nawait import("./b.js");');
  writeFileSync(join(src, "b.ts"), 'import "./a.js";');

  const run = () => spawnSync(process.execPath, [check], { cwd, encoding: "utf8" });
  const cycle = run();
  assert.equal(cycle.status, 1);
  assert.match(cycle.stderr, /a\.ts -> .*b\.ts -> .*a\.ts/);

  writeFileSync(join(src, "b.ts"), 'import type { A } from "./a.js";\nexport type B = A;');
  const typeOnly = run();
  assert.equal(typeOnly.status, 0, typeOnly.stderr);
});

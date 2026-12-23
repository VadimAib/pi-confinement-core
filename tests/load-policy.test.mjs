import assert from "node:assert/strict";
import { loadPolicy } from "../src/policy.ts";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---- loadPolicy(cwd) finds <cwd>/.pi/sandbox.json (directory contract, not file) ----
const dir1 = mkdtempSync(join(tmpdir(), "pi-conf-test-"));
mkdirSync(join(dir1, ".pi"), { recursive: true });
writeFileSync(
  join(dir1, ".pi", "sandbox.json"),
  JSON.stringify({
    level: "policy",
    allowRead: ["/proj"],
    denyRead: ["**/.ssh/**"],
    allowedDomains: ["registry.npmjs.org"],
  }),
  "utf-8",
);
const loaded = await loadPolicy(dir1);
assert.strictEqual(loaded.level, "policy");
assert.deepStrictEqual(loaded.allowRead, ["/proj"]);
assert.deepStrictEqual(loaded.denyRead, ["**/.ssh/**"]);
assert.deepStrictEqual(loaded.allowedDomains, ["registry.npmjs.org"]);
assert.strictEqual(loaded.cwd, dir1);
rmSync(dir1, { recursive: true, force: true });

// ---- malformed JSON inside <cwd>/.pi/sandbox.json throws (fail-closed) ----
const dir2 = mkdtempSync(join(tmpdir(), "pi-conf-test-"));
mkdirSync(join(dir2, ".pi"), { recursive: true });
writeFileSync(join(dir2, ".pi", "sandbox.json"), "{ not valid json", "utf-8");
await assert.rejects(loadPolicy(dir2), /not valid JSON/);
rmSync(dir2, { recursive: true, force: true });

// ---- missing level throws ----
const dir3 = mkdtempSync(join(tmpdir(), "pi-conf-test-"));
mkdirSync(join(dir3, ".pi"), { recursive: true });
writeFileSync(join(dir3, ".pi", "sandbox.json"), JSON.stringify({ allowRead: [] }), "utf-8");
await assert.rejects(loadPolicy(dir3), /invalid level/);
rmSync(dir3, { recursive: true, force: true });

// ---- no config at either location returns default none policy ----
const dir4 = mkdtempSync(join(tmpdir(), "pi-conf-test-"));
const missing = await loadPolicy(dir4);
assert.strictEqual(missing.level, "none");
rmSync(dir4, { recursive: true, force: true });

// ---- project-local config wins over global: only <cwd>/.pi/sandbox.json is read
// when it exists (it does here); global is a fallback, not a merge ----
const dir5 = mkdtempSync(join(tmpdir(), "pi-conf-test-"));
mkdirSync(join(dir5, ".pi"), { recursive: true });
writeFileSync(
  join(dir5, ".pi", "sandbox.json"),
  JSON.stringify({ level: "kernel", allowRead: ["/a"] }),
  "utf-8",
);
const kernel = await loadPolicy(dir5);
assert.strictEqual(kernel.level, "kernel");
assert.deepStrictEqual(kernel.allowRead, ["/a"]);
rmSync(dir5, { recursive: true, force: true });

console.log("ok - loadPolicy directory contract");

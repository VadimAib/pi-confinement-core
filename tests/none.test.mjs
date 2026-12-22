import assert from "node:assert/strict";
import { NoneProvider } from "../src/backends/none.ts";

const provider = new NoneProvider();

assert.strictEqual(provider.name, "none");
assert.strictEqual(provider.contractVersion, 2);

const probe = await provider.probe();
assert.strictEqual(probe.ok, true);
assert.strictEqual(probe.level, "none");

const wrapped = await provider.wrap(
  { command: "node", args: ["-e", "1"], cwd: "/tmp", env: { FOO: "bar" } },
  { level: "none", allowRead: [], allowWrite: [], allowedDomains: [], allowedCommands: [], env: {}, cwd: "/tmp" },
);
assert.strictEqual(wrapped.command, "node");
assert.deepStrictEqual(wrapped.args, ["-e", "1"]);
assert.strictEqual(wrapped.cwd, "/tmp");
assert.deepStrictEqual(wrapped.env, { FOO: "bar" });
assert.strictEqual(wrapped.describe, "none");
assert.strictEqual(wrapped.killTree, undefined);

console.log("ok - none backend passthrough");

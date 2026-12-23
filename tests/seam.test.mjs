import assert from "node:assert/strict";
import { wrapSpawn } from "../src/seam.ts";
import { loadPolicy } from "../src/policy.ts";
import { registry } from "../src/registry.ts";

// ---- level none: passthrough, no probe failure ----
const noneSpec = await wrapSpawn(
  { command: "node", args: ["-e", "1"], cwd: "/tmp", env: { A: "1" } },
  { level: "none", allowRead: [], allowWrite: [], denyRead: [], denyWrite: [], deniedDomains: [], allowedDomains: [], allowedCommands: [], env: {}, denyEnv: [], cwd: "/tmp" },
);
assert.strictEqual(noneSpec.command, "node");
assert.strictEqual(noneSpec.describe, "none");

// ---- level policy: works ----
const policySpec = await wrapSpawn(
  { command: "node", args: [], cwd: "/proj", env: { PI_X: "1" } },
  { level: "policy", allowRead: [], allowWrite: [], denyRead: [], denyWrite: [], deniedDomains: [], allowedDomains: [], allowedCommands: ["node"], env: { PI_X: "1" }, denyEnv: [], cwd: "/proj" },
);
assert.strictEqual(policySpec.describe, "policy");

// ---- fail-closed: a backend whose probe fails makes wrapSpawn throw ----
// Register a fake provider under the "srt" name so the kernel level resolves to it.
const failing = {
  name: "srt",
  contractVersion: 2,
  async probe() {
    return { ok: false, level: "kernel", reason: "engine not installed" };
  },
  async wrap() {
    throw new Error("must not be reached");
  },
  async dispose() {},
};
registry.register(failing);
await assert.rejects(
  wrapSpawn(
    { command: "node", args: [], cwd: "/tmp", env: {} },
    { level: "kernel", allowRead: [], allowWrite: [], denyRead: [], denyWrite: [], deniedDomains: [], allowedDomains: [], allowedCommands: [], env: {}, denyEnv: [], cwd: "/tmp" },
  ),
  /failed probe[\s\S]*Refusing to run unsandboxed/,
);

// ---- loadPolicy with no config returns default none ----
const defaultPolicy = await loadPolicy();
assert.strictEqual(defaultPolicy.level, "none");
assert.deepStrictEqual(defaultPolicy.allowRead, []);
assert.deepStrictEqual(defaultPolicy.env, {});

console.log("ok - seam fail-closed + default policy");

// ---------------------------------------------------------------------------
// Review P2: the one test that would have caught the "kernel level lies" defect.
// wrapSpawn at level kernel must either throw (probe failed, fail-closed) or return a
// command DIFFERENT from the input. A passthrough labelled "srt (fs+net)" is the worst
// possible failure for a security tool.
//
// Driven by a fake provider registered under "srt" so the test is deterministic and
// headless. The real backend is covered by `npm run test:real`.
// ---------------------------------------------------------------------------
{
  const input = { command: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c", "echo hi"], cwd: "/tmp", env: {} };
  const kernelPolicy = {
    level: "kernel",
    allowRead: [],
    allowWrite: [],
    denyRead: [],
    denyWrite: [],
    deniedDomains: [],
    allowedDomains: [],
    allowedCommands: [],
    env: {},
    denyEnv: [],
    cwd: "/tmp",
  };

  // A provider that wraps: the returned command must differ from the input.
  registry.register({
    name: "srt",
    contractVersion: 2,
    async probe() {
      return { ok: true, level: "kernel" };
    },
    async wrap(spec) {
      return {
        command: "C:\\fake\\srt-win.exe",
        args: ["--srt-win", "exec", "--", spec.command, ...spec.args],
        cwd: spec.cwd,
        env: spec.env,
        describe: "srt (fs+net)",
      };
    },
    async dispose() {},
  });

  const wrapped = await wrapSpawn(input, kernelPolicy);
  assert.strictEqual(wrapped.describe, "srt (fs+net)");
  assert.notStrictEqual(
    wrapped.command,
    input.command,
    "kernel level must not return the unwrapped command",
  );
  assert.ok(
    wrapped.args.includes(input.command),
    "the wrapped argv must still name the original command",
  );

  // A provider that fails the probe: wrapSpawn must throw, never fall back to passthrough.
  registry.register({
    name: "srt",
    contractVersion: 2,
    async probe() {
      return { ok: false, level: "kernel", reason: "engine not installed" };
    },
    async wrap() {
      throw new Error("must not be reached");
    },
    async dispose() {},
  });
  await assert.rejects(
    wrapSpawn(input, kernelPolicy),
    /failed probe[\s\S]*Refusing to run unsandboxed/,
    "a failed kernel probe must throw, not run unsandboxed",
  );
}

console.log("ok - wrapSpawn kernel either wraps or throws (never lies)");

// ---------------------------------------------------------------------------
// A failed probe must not be cached: a transient failure (a stale helper holding the
// session lock) has to be retried on the next spawn, not frozen into "kernel is broken"
// for the life of the process.
// ---------------------------------------------------------------------------
{
  registry.clearAll(); // isolate from other test files that share the "srt" registry entry
  let attempts = 0;
  registry.register({
    name: "srt",
    contractVersion: 2,
    async probe() {
      attempts++;
      // Fail the first time, succeed afterwards.
      return attempts === 1
        ? { ok: false, level: "kernel", reason: "transient lock" }
        : { ok: true, level: "kernel" };
    },
    async wrap(spec) {
      return { ...spec, command: "wrapped", describe: "srt (fs+net)" };
    },
    async dispose() {},
  });

  const kernelPolicy = {
    level: "kernel",
    allowRead: [],
    allowWrite: [],
    denyRead: [],
    denyWrite: [],
    deniedDomains: [],
    allowedDomains: [],
    allowedCommands: [],
    env: {},
    denyEnv: [],
    cwd: "/tmp",
  };
  const input = { command: "node", args: [], cwd: "/tmp", env: {} };

  await assert.rejects(wrapSpawn(input, kernelPolicy), /failed probe/, "first attempt fails");
  const second = await wrapSpawn(input, kernelPolicy);
  assert.strictEqual(second.command, "wrapped", "a transient failure must be retried");
  assert.strictEqual(attempts, 2, "the failed probe must not be cached");
  registry.clearAll(); // leave the registry clean for the next test file
}

console.log("ok - a failed probe is retried, not cached");

// ---- shutdown(): every registered provider is disposed, and the probe cache is dropped ----
{
  const { shutdown } = await import("../src/seam.ts");
  const disposed = [];
  const provider = {
    name: "srt",
    contractVersion: 2,
    async probe() {
      return { ok: true, level: "kernel" };
    },
    async wrap(spec) {
      return { ...spec, describe: "wrapped" };
    },
    async dispose() {
      disposed.push("srt");
    },
  };
  registry.register(provider);
  registry.setProbe("srt", { ok: true, level: "kernel" });

  await shutdown();
  assert.deepStrictEqual(disposed, ["srt"], "shutdown must dispose every registered provider");
  assert.strictEqual(
    registry.getProbe("srt"),
    undefined,
    "shutdown must drop the cached probe: it described a session that is gone",
  );

  // A provider whose dispose throws must not stop the others.
  const failing = {
    name: "none",
    contractVersion: 2,
    async probe() {
      return { ok: true, level: "none" };
    },
    async wrap(spec) {
      return { ...spec, describe: "none" };
    },
    async dispose() {
      throw new Error("teardown failed");
    },
  };
  registry.register(failing);
  registry.register(provider);
  disposed.length = 0;
  await shutdown();
  assert.deepStrictEqual(disposed, ["srt"], "a throwing dispose must not stop the rest");
}

console.log("ok - shutdown disposes every provider and clears the probe cache");

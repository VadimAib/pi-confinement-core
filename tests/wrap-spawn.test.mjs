// tests/wrap-spawn.test.mjs — wrapSpawn across different policies.
//
// For each policy level: none (passthrough), policy (advisory checks), kernel (fail-closed).
// Kernel is driven by fake providers registered under "srt", so the test is deterministic
// and headless — no srt-win.exe, no machine state.
import assert from "node:assert/strict";
import { wrapSpawn } from "../src/seam.ts";
import { registry } from "../src/registry.ts";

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

const policyPolicy = {
  level: "policy",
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

const nonePolicy = {
  level: "none",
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

// ---- level none: passthrough, env unchanged ----
{
  const wrapped = await wrapSpawn(
    { command: "node", args: ["-e", "1"], cwd: "/tmp", env: { A: "1", B: "2" } },
    nonePolicy,
  );
  assert.strictEqual(wrapped.command, "node");
  assert.deepStrictEqual(wrapped.args, ["-e", "1"]);
  assert.strictEqual(wrapped.cwd, "/tmp");
  assert.deepStrictEqual(wrapped.env, { A: "1", B: "2" });
  assert.strictEqual(wrapped.describe, "none");
  console.log("ok - wrapSpawn(level none) is a passthrough");
}

// ---- level policy: allowed command + env scrub ----
{
  const wrapped = await wrapSpawn(
    {
      command: "node",
      args: ["script.js"],
      cwd: "/proj/sub",
      env: { PI_TOKEN: "abc", NODE_ENV: "dev" },
    },
    {
      ...policyPolicy,
      allowRead: ["/proj"],
      allowWrite: ["/proj/out"],
      allowedCommands: ["node"],
      env: { PI_TOKEN: "abc" },
      cwd: "/proj",
    },
  );
  assert.strictEqual(wrapped.command, "node");
  assert.deepStrictEqual(wrapped.args, ["script.js"]);
  assert.strictEqual(wrapped.cwd, "/proj/sub");
  // PI_TOKEN forced by override, NODE_ENV passes through (not in denyEnv)
  assert.deepStrictEqual(wrapped.env, { PI_TOKEN: "abc", NODE_ENV: "dev" });
  assert.strictEqual(wrapped.describe, "policy");
  console.log("ok - wrapSpawn(level policy) scrubs env and passes allowed command");
}

// ---- level policy: disallowed command throws ----
{
  await assert.rejects(
    wrapSpawn(
      { command: "curl", args: ["example.com"], cwd: "/proj", env: {} },
      { ...policyPolicy, allowedCommands: ["node"], cwd: "/proj" },
    ),
    /command not allowed by policy/,
    "a command not in allowedCommands must be refused",
  );
  console.log("ok - wrapSpawn(level policy) refuses a disallowed command");
}

// ---- level policy: cwd outside policy cwd throws ----
{
  await assert.rejects(
    wrapSpawn(
      { command: "node", args: [], cwd: "/etc", env: {} },
      { ...policyPolicy, allowedCommands: ["node"], cwd: "/proj" },
    ),
    /cwd outside policy cwd/,
    "a cwd outside the policy cwd must be refused",
  );
  console.log("ok - wrapSpawn(level policy) confines cwd");
}

// ---- level kernel: failed probe throws, never falls back to passthrough ----
{
  registry.clearAll();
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
    wrapSpawn({ command: "node", args: [], cwd: "/tmp", env: {} }, kernelPolicy),
    /failed probe[\s\S]*Refusing to run unsandboxed/,
    "a failed kernel probe must throw, not run unsandboxed",
  );
  console.log("ok - wrapSpawn(level kernel) fail-closes on a failed probe");
}

// ---- level kernel: probe ok wraps the command ----
{
  registry.clearAll();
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
  const wrapped = await wrapSpawn(
    { command: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["-c", "echo hi"], cwd: "/tmp", env: {} },
    kernelPolicy,
  );
  assert.strictEqual(wrapped.describe, "srt (fs+net)");
  assert.notStrictEqual(wrapped.command, "C:\\Program Files\\Git\\bin\\bash.exe", "kernel must not return the unwrapped command");
  assert.ok(wrapped.args.includes("C:\\Program Files\\Git\\bin\\bash.exe"), "the wrapped argv names the original command");
  console.log("ok - wrapSpawn(level kernel) wraps the command when the probe passes");
}

// ---- level kernel: env is merged (spec.env + ASRT env wins) ----
{
  registry.clearAll();
  registry.register({
    name: "srt",
    contractVersion: 2,
    async probe() {
      return { ok: true, level: "kernel" };
    },
    async wrap(spec) {
      return {
        command: "srt-win.exe",
        args: ["--", spec.command],
        cwd: spec.cwd,
        env: { ...spec.env, HTTP_PROXY: "http://srt.token@localhost:60081" },
        describe: "srt (fs+net)",
      };
    },
    async dispose() {},
  });
  const wrapped = await wrapSpawn(
    { command: "node", args: [], cwd: "/tmp", env: { CANARY_MARKER: "x" } },
    kernelPolicy,
  );
  assert.strictEqual(wrapped.env.CANARY_MARKER, "x", "spec.env reaches the child");
  assert.strictEqual(
    wrapped.env.HTTP_PROXY,
    "http://srt.token@localhost:60081",
    "ASRT's proxy settings win on a conflict",
  );
  console.log("ok - wrapSpawn(level kernel) merges spec.env with ASRT env");
}

console.log("all wrapSpawn policy tests passed");

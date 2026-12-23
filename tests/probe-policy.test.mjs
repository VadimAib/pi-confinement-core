// tests/probe-policy.test.mjs — probePolicy across backends.
//
// probePolicy(policy) probes the backend for a policy without wrapping anything and
// returns { ok, level, reason? }. It does NOT throw on a failed probe (unlike wrapSpawn,
// which is fail-closed).
//
// "none" and "policy" are exercised through probePolicy itself. "kernel" is exercised by
// driving SrtProvider.probe() directly with a fake ASRT module, because probePolicy routes
// through the process-wide registry which other test files also write to (top-level await
// makes the modules interleave). Both approaches test the same probe behaviour.
import assert from "node:assert/strict";
import { probePolicy } from "../src/seam.ts";
import { SrtProvider } from "../src/backends/srt.ts";

const base = (level) => ({
  level,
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
});

/** A fake ASRT module whose initialize is configurable. */
function fakeAsrt({ initialize, reset } = {}) {
  const calls = { initialize: 0, reset: 0 };
  const mod = {
    VENDORED_SRT_WIN_EXE: "C:\\fake\\srt-win.exe",
    resolveSrtWin: () => ({ exe: "C:\\fake\\srt-win.exe", prependArgs: [] }),
    checkWindowsDependenciesAsync: async () => ({ warnings: [], errors: [] }),
    SandboxManager: {
      initialize: async () => {
        calls.initialize++;
        if (initialize) return initialize();
      },
      reset: async () => {
        calls.reset++;
        if (reset) return reset();
      },
      wrapWithSandboxArgv: async () => ({ argv: ["wrapped"], env: {} }),
    },
  };
  return { mod, calls };
}

// ---- level none: probe passes ----
{
  const result = await probePolicy(base("none"));
  assert.strictEqual(result.ok, true, "none probe must pass");
  assert.strictEqual(result.level, "none");
  console.log("ok - probePolicy(level none)");
}

// ---- level policy: probe passes ----
{
  const result = await probePolicy(base("policy"));
  assert.strictEqual(result.ok, true, "policy probe must pass");
  assert.strictEqual(result.level, "policy");
  console.log("ok - probePolicy(level policy)");
}

// ---- level kernel, probe ok: initialize succeeds ----
{
  const { mod } = fakeAsrt();
  const p = new SrtProvider({ loadModule: async () => mod });
  const result = await p.probe();
  assert.deepStrictEqual(result, { ok: true, level: "kernel" });
  await p.dispose();
  console.log("ok - probePolicy(level kernel, healthy)");
}

// ---- level kernel, probe fails: returns ok:false with reason, does not throw ----
{
  const { mod } = fakeAsrt({
    initialize: () => {
      throw new Error("engine not installed");
    },
  });
  const p = new SrtProvider({ loadModule: async () => mod });
  const result = await p.probe();
  assert.strictEqual(result.ok, false, "failed probe must report ok:false");
  assert.strictEqual(result.level, "kernel");
  assert.match(String(result.reason), /engine not installed/, "reason carried through");
  await p.dispose();
  console.log("ok - probePolicy(level kernel, failed probe returns ok:false without throwing)");
}

// ---- level kernel, probe covers initialize: a hanging initialize times out ----
{
  const { mod } = fakeAsrt({ initialize: () => new Promise(() => {}) });
  const p = new SrtProvider({ loadModule: async () => mod, initializeTimeoutMs: 60 });
  const started = Date.now();
  const result = await p.probe();
  const elapsed = Date.now() - started;
  assert.strictEqual(result.ok, false, "hanging initialize must be a failed probe");
  assert.match(String(result.reason), /initialize timed out/i, "reason names the timeout");
  assert.ok(elapsed < 5000, `probe must return promptly, took ${elapsed} ms`);
  await p.dispose();
  console.log("ok - probePolicy(level kernel, hanging initialize times out)");
}

console.log("all probePolicy tests passed");

// tests/dispose.test.mjs — dispose() releases resources for each backend.
//
// dispose() is part of the SandboxProvider contract (contractVersion 2). The kernel
// backend holds resources outside this process: srt-win.exe helpers and ASRT's session
// ACEs/proxy listeners. The policy and none backends hold nothing outside the process,
// so their dispose() is a no-op.
//
// All cases are headless: no srt-win.exe, no machine state, no tokens.
import assert from "node:assert/strict";
import { NoneProvider } from "../src/backends/none.ts";
import { PolicyProvider } from "../src/backends/policy.ts";
import { SrtProvider } from "../src/backends/srt.ts";

// ---- none: dispose is a no-op, idempotent, safe before any wrap ----
{
  const p = new NoneProvider();
  assert.strictEqual(typeof p.dispose, "function", "none provider has dispose()");
  await p.dispose(); // before any wrap: must not throw
  await p.dispose();
  await p.dispose(); // idempotent
  console.log("ok - dispose() on none is idempotent and safe before wrap");
}

// ---- policy: dispose is a no-op, idempotent ----
{
  const p = new PolicyProvider();
  await p.dispose();
  await p.dispose();
  const wrapped = await p.wrap(
    { command: "node", args: [], cwd: "/proj", env: {} },
    { level: "policy", allowRead: [], allowWrite: [], denyRead: [], denyWrite: [], deniedDomains: [], allowedDomains: [], allowedCommands: ["node"], env: {}, denyEnv: [], cwd: "/proj" },
  );
  assert.strictEqual(wrapped.describe, "policy");
  await p.dispose(); // after wrap still no-op
  console.log("ok - dispose() on policy is idempotent");
}

// ---- srt: dispose clears the initialized flag so a later wrap re-initializes ----
{
  const calls = { initialize: 0, reset: 0 };
  const mod = {
    VENDORED_SRT_WIN_EXE: "C:\\fake\\srt-win.exe",
    resolveSrtWin: () => ({ exe: "C:\\fake\\srt-win.exe", prependArgs: [] }),
    checkWindowsDependenciesAsync: async () => ({ warnings: [], errors: [] }),
    SandboxManager: {
      initialize: async () => { calls.initialize++; },
      reset: async () => { calls.reset++; },
      wrapWithSandboxArgv: async () => ({ argv: ["wrapped"], env: {} }),
    },
  };
  const p = new SrtProvider({ loadModule: async () => mod });

  // before any wrap: dispose must not throw and must not reset
  await p.dispose();
  assert.strictEqual(calls.reset, 0, "dispose before any wrap must not reset");

  // wrap initializes once
  await p.wrap(
    { command: "node", args: [], cwd: "/tmp", env: {} },
    { level: "kernel", allowRead: [], allowWrite: [], denyRead: [], denyWrite: [], deniedDomains: [], allowedDomains: [], allowedCommands: [], env: {}, denyEnv: [], cwd: "/tmp" },
  );
  assert.strictEqual(calls.initialize, 1);

  // dispose resets the session
  await p.dispose();
  assert.strictEqual(calls.reset, 1, "dispose must reset the ASRT session");

  // after dispose, a wrap must initialize again rather than reuse a dead session
  await p.wrap(
    { command: "node", args: [], cwd: "/tmp", env: {} },
    { level: "kernel", allowRead: [], allowWrite: [], denyRead: [], denyWrite: [], deniedDomains: [], allowedDomains: [], allowedCommands: [], env: {}, denyEnv: [], cwd: "/tmp" },
  );
  assert.strictEqual(calls.initialize, 2, "dispose cleared the initialized flag");
  assert.strictEqual(calls.reset, 1);

  await p.dispose();
  console.log("ok - dispose() on srt clears state and lets wrap re-initialize");
}

// ---- srt: dispose is best-effort — a throwing reset does not throw ----
{
  const calls = { reset: 0 };
  const mod = {
    VENDORED_SRT_WIN_EXE: "C:\\fake\\srt-win.exe",
    resolveSrtWin: () => ({ exe: "C:\\fake\\srt-win.exe", prependArgs: [] }),
    SandboxManager: {
      initialize: async () => {},
      reset: async () => { calls.reset++; throw new Error("reset failed"); },
      wrapWithSandboxArgv: async () => ({ argv: ["wrapped"], env: {} }),
    },
  };
  const p = new SrtProvider({ loadModule: async () => mod });
  await p.wrap(
    { command: "node", args: [], cwd: "/tmp", env: {} },
    { level: "kernel", allowRead: [], allowWrite: [], denyRead: [], denyWrite: [], deniedDomains: [], allowedDomains: [], allowedCommands: [], env: {}, denyEnv: [], cwd: "/tmp" },
  );
  // must not throw even though reset fails
  await p.dispose();
  assert.strictEqual(calls.reset, 1, "dispose attempted reset even though it throws");
  console.log("ok - dispose() is best-effort: a throwing reset does not throw");
}

console.log("all dispose() tests passed");

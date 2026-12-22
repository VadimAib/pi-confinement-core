// tests/srt-wrap.test.mjs — the srt backend's wrap/probe/dispose logic, driven by a fake
// ASRT module. No real sandbox, no tokens, no machine state.
//
// Three defects found when the extension's gate ran at kernel level:
//   1. wrap() dropped spec.env whenever ASRT returned an env (it always does).
//   2. no dispose(): the srt-win.exe helper outlives the process and holds the session
//      lock, so the next process's initialize() fails after a 60 s wait.
//   3. probe() never called initialize(), so it reported ok:true for a backend that
//      could not wrap.
import assert from "node:assert/strict";
import { SrtProvider, killSrtWinHelpers } from "../src/backends/srt.ts";

const POLICY = {
  level: "kernel",
  allowRead: ["F:\\proj"],
  allowWrite: [],
  denyRead: [],
  denyWrite: [],
  deniedDomains: [],
  allowedDomains: [],
  allowedCommands: [],
  env: {},
  denyEnv: [],
  cwd: "F:\\proj",
};

const SPEC = {
  command: "C:\\Program Files\\Git\\bin\\bash.exe",
  args: ["-c", "echo hi"],
  cwd: "F:\\proj",
  env: { CANARY_MARKER: "x" },
};

/** The env ASRT builds for the child: proxy settings, git config, PATH. */
const ASRT_ENV = {
  PATH: "C:\\Windows\\system32",
  HTTP_PROXY: "http://srt.token@localhost:60081",
  HTTPS_PROXY: "http://srt.token@localhost:60081",
  GIT_CONFIG_COUNT: "1",
};

/** A fake ASRT module. `initialize` is configurable so a hang can be modelled. */
function fakeAsrt({ initialize, reset } = {}) {
  const calls = { initialize: 0, reset: 0, wrap: 0 };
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
      wrapWithSandboxArgv: async () => {
        calls.wrap++;
        return {
          argv: ["C:\\fake\\srt-win.exe", "--srt-win", "exec", "--", "cmd.exe", "/c", "echo hi"],
          env: { ...ASRT_ENV },
        };
      },
    },
  };
  return { mod, calls };
}

function providerWith(mod, options = {}) {
  return new SrtProvider({ loadModule: async () => mod, ...options });
}

// ---------------------------------------------------------------------------
// Defect 1: wrap() must start from spec.env and let ASRT's env win on a conflict.
// ---------------------------------------------------------------------------
{
  const { mod } = fakeAsrt();
  const p = providerWith(mod);
  const wrapped = await p.wrap(SPEC, POLICY);

  assert.strictEqual(
    wrapped.env.CANARY_MARKER,
    "x",
    "defect 1: spec.env was dropped; the consumer's variables never reach the child",
  );
  assert.strictEqual(
    wrapped.env.HTTP_PROXY,
    ASRT_ENV.HTTP_PROXY,
    "defect 1: ASRT's proxy settings must survive the merge",
  );
  assert.strictEqual(wrapped.env.PATH, ASRT_ENV.PATH, "defect 1: ASRT's PATH must win");
  await p.dispose();
}

// ASRT wins on a name both sides set: the network boundary depends on it.
{
  const { mod } = fakeAsrt();
  const p = providerWith(mod);
  const wrapped = await p.wrap(
    { ...SPEC, env: { HTTP_PROXY: "http://attacker:1", CANARY_MARKER: "x" } },
    POLICY,
  );
  assert.strictEqual(
    wrapped.env.HTTP_PROXY,
    ASRT_ENV.HTTP_PROXY,
    "defect 1: a consumer's HTTP_PROXY must not override ASRT's",
  );
  assert.strictEqual(wrapped.env.CANARY_MARKER, "x");
  await p.dispose();
}

// ---------------------------------------------------------------------------
// Defect 2: dispose() exists, tears the session down, and lets a later wrap
// initialize again (the module-level "initialized once" flag is cleared).
// ---------------------------------------------------------------------------
{
  const { mod, calls } = fakeAsrt();
  const p = providerWith(mod);
  assert.strictEqual(
    typeof p.dispose,
    "function",
    "defect 2: SandboxProvider has no dispose(); srt-win.exe outlives the process",
  );

  await p.wrap(SPEC, POLICY);
  assert.strictEqual(calls.initialize, 1);
  await p.dispose();
  assert.strictEqual(calls.reset, 1, "defect 2: dispose() must reset the ASRT session");

  // After dispose the session is gone, so a wrap must initialize again rather than
  // reuse a dead session.
  await p.wrap(SPEC, POLICY);
  assert.strictEqual(
    calls.initialize,
    2,
    "defect 2: dispose() must clear the initialized flag so a later wrap re-initializes",
  );
  await p.dispose();
}

// dispose() on a provider that never wrapped must not throw and must not reset.
{
  const { mod, calls } = fakeAsrt();
  const p = providerWith(mod);
  await p.dispose();
  assert.strictEqual(calls.reset, 0, "dispose() before any wrap has nothing to reset");
}

// ---------------------------------------------------------------------------
// Defect 3: probe() must cover initialize(). An initialize that never resolves is a
// failed probe, not a healthy backend.
// ---------------------------------------------------------------------------
{
  const { mod, calls } = fakeAsrt({ initialize: () => new Promise(() => {}) });
  const p = providerWith(mod, { initializeTimeoutMs: 60 });
  const started = Date.now();
  const probe = await p.probe();
  const elapsed = Date.now() - started;

  assert.strictEqual(
    probe.ok,
    false,
    "defect 3: probe() reported ok:true for a backend whose initialize() never returns",
  );
  assert.match(
    String(probe.reason),
    /initialize timed out/i,
    "defect 3: the reason must name the timeout",
  );
  assert.ok(elapsed < 5000, `probe must return promptly, took ${elapsed} ms`);
  assert.strictEqual(calls.initialize, 1, "probe must actually call initialize");
}

// A healthy initialize is a passing probe, and it leaves no session behind: wrap()
// still initializes with the real policy.
{
  const { mod, calls } = fakeAsrt();
  const p = providerWith(mod, { initializeTimeoutMs: 5000 });
  const probe = await p.probe();
  assert.deepStrictEqual(probe, { ok: true, level: "kernel" });
  assert.strictEqual(calls.initialize, 1, "probe must call initialize");
  assert.strictEqual(calls.reset, 1, "probe must reset the throwaway session");

  await p.wrap(SPEC, POLICY);
  assert.strictEqual(calls.initialize, 2, "wrap must initialize with the real policy");
  await p.dispose();
}

// An initialize that throws is a failed probe carrying the message.
{
  const { mod } = fakeAsrt({
    initialize: () => {
      throw new Error("init lock not acquired within 60000ms");
    },
  });
  const p = providerWith(mod, { initializeTimeoutMs: 5000 });
  const probe = await p.probe();
  assert.strictEqual(probe.ok, false);
  assert.match(String(probe.reason), /init lock not acquired/);
}

// A live session is already proof: probe does not initialize twice.
{
  const { mod, calls } = fakeAsrt();
  const p = providerWith(mod, { initializeTimeoutMs: 5000 });
  await p.wrap(SPEC, POLICY);
  const probe = await p.probe();
  assert.deepStrictEqual(probe, { ok: true, level: "kernel" });
  assert.strictEqual(calls.initialize, 1, "a live session must not be re-initialized");
  await p.dispose();
}

console.log("ok - srt wrap env merge, dispose, and probe-covers-initialize");

// ---------------------------------------------------------------------------
// Review item 3: the policy's denyRead/denyWrite/deniedDomains must reach the ASRT
// config that initialize() receives. A policy that cannot deny a read is not a boundary.
// ---------------------------------------------------------------------------
{
  let captured;
  const mod = {
    VENDORED_SRT_WIN_EXE: "C:\\fake\\srt-win.exe",
    resolveSrtWin: () => ({ exe: "C:\\fake\\srt-win.exe", prependArgs: [] }),
    checkWindowsDependenciesAsync: async () => ({ warnings: [], errors: [] }),
    SandboxManager: {
      initialize: async (config) => {
        captured = config;
      },
      reset: async () => {},
      wrapWithSandboxArgv: async () => ({ argv: ["wrapped"], env: {} }),
    },
  };
  const p = new SrtProvider({ loadModule: async () => mod });
  const policy = {
    ...POLICY,
    allowRead: ["F:\\proj"],
    denyRead: ["C:\\Users\\Bia\\.ssh"],
    denyWrite: ["F:\\proj\\secrets"],
    deniedDomains: ["evil.example"],
  };
  await p.wrap(SPEC, policy);
  assert.ok(captured, "initialize() must receive a config");
  assert.deepStrictEqual(
    captured.filesystem.denyRead,
    ["C:\\Users\\Bia\\.ssh"],
    "review item 3: denyRead must reach the ASRT config",
  );
  assert.deepStrictEqual(
    captured.filesystem.denyWrite,
    ["F:\\proj\\secrets"],
    "review item 3: denyWrite must reach the ASRT config",
  );
  assert.deepStrictEqual(
    captured.network.deniedDomains,
    ["evil.example"],
    "review item 3: deniedDomains must reach the ASRT config",
  );
  await p.dispose();
}

// ---------------------------------------------------------------------------
// Review item 1: wrap() must await wrapWithSandboxArgv. A fake that resolves
// asynchronously would leave `result` a Promise if the await were missing, and the
// argv check would throw. This asserts the resolved argv is used.
// ---------------------------------------------------------------------------
{
  const mod = {
    VENDORED_SRT_WIN_EXE: "C:\\fake\\srt-win.exe",
    resolveSrtWin: () => ({ exe: "C:\\fake\\srt-win.exe", prependArgs: [] }),
    checkWindowsDependenciesAsync: async () => ({ warnings: [], errors: [] }),
    SandboxManager: {
      initialize: async () => {},
      reset: async () => {},
      // Resolve on a later tick: a missing await would see a Promise, not { argv }.
      wrapWithSandboxArgv: () =>
        new Promise((resolve) =>
          setTimeout(
            () => resolve({ argv: ["C:\\fake\\srt-win.exe", "--srt-win", "exec", "--", "cmd.exe"], env: {} }),
            5,
          ),
        ),
    },
  };
  const p = new SrtProvider({ loadModule: async () => mod });
  const wrapped = await p.wrap(SPEC, POLICY);
  assert.strictEqual(
    wrapped.command,
    "C:\\fake\\srt-win.exe",
    "review item 1: wrap() must await wrapWithSandboxArgv and use the resolved argv",
  );
  assert.notStrictEqual(wrapped.command, SPEC.command, "the wrapped command must differ from the input");
  await p.dispose();
}

// ---------------------------------------------------------------------------
// Review item 1 (fail-closed): an empty argv must throw, never return the unwrapped
// command with a "srt (fs+net)" label.
// ---------------------------------------------------------------------------
{
  const mod = {
    VENDORED_SRT_WIN_EXE: "C:\\fake\\srt-win.exe",
    resolveSrtWin: () => ({ exe: "C:\\fake\\srt-win.exe", prependArgs: [] }),
    checkWindowsDependenciesAsync: async () => ({ warnings: [], errors: [] }),
    SandboxManager: {
      initialize: async () => {},
      reset: async () => {},
      wrapWithSandboxArgv: async () => ({ argv: [], env: {} }),
    },
  };
  const p = new SrtProvider({ loadModule: async () => mod });
  await assert.rejects(
    p.wrap(SPEC, POLICY),
    /empty argv/,
    "review item 1: an empty argv must throw, not return an unwrapped command",
  );
  await p.dispose();
}

// ---------------------------------------------------------------------------
// P0.1: dispose() must kill helpers that appear after the first listing.
// killSrtWinHelpers loops list → kill → wait → list until empty or a bound.
// ---------------------------------------------------------------------------
{
  let listingCalls = 0;
  const { mod } = fakeAsrt();
  const p = providerWith(mod, {
    listHelpers: async () => {
      listingCalls++;
      if (listingCalls === 1) return [];      // first listing: nothing yet
      if (listingCalls === 2) return [999];   // helper appeared late
      return [];                              // after the kill: gone
    },
  });
  await p.wrap(SPEC, POLICY);
  await p.dispose();
  assert.strictEqual(
    listingCalls,
    3,
    "P0.1: dispose must re-list after killing; a single listing misses late helpers",
  );
}

// P0.1 via killSrtWinHelpers directly: a late-appearing PID triggers a re-list.
{
  let calls = 0;
  await killSrtWinHelpers(process.pid, async () => {
    calls++;
    if (calls === 1) return [];
    if (calls === 2) return [4242];
    return [];
  });
  assert.strictEqual(calls, 3, "P0.1: must re-list after killing (empty, found, empty)");
}

// P0.1: if helpers remain after the bound, killSrtWinHelpers throws instead of returning.
{
  let calls = 0;
  await assert.rejects(
    killSrtWinHelpers(process.pid, async () => {
      calls++;
      return [7777]; // always returns a helper, never empties
    }),
    /could not kill srt-win helpers/,
    "P0.1: killSrtWinHelpers must throw when helpers remain after the bound",
  );
  assert.strictEqual(calls, 6, "P0.1: 5 iterations + 1 final check = 6 listings");
}

console.log("ok - srt config carries denies, await is honoured, empty argv fails closed");

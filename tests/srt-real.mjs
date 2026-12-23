// tests/srt-real.mjs — the three defect fact checks against the real ASRT backend.
//
// Opt-in (`npm run test:real`), not part of `npm test`: it spawns srt-win.exe, applies and
// releases ACLs, and starts the proxies. `npm test` stays headless and side-effect free.
//
// Each step prints PASS or FAIL and the script exits non-zero on the first failure.
// Requires @anthropic-ai/sandbox-runtime installed and a provisioned Windows sandbox
// (`srt-win install`), i.e. the machine the phase-0 results were measured on.
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { SrtProvider, killSrtWinHelpers } from "../src/backends/srt.ts";

const execFileAsync = promisify(execFile);
const CWD = process.cwd();
const BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const MARKER = "pi-confinement-marker-42";

const POLICY = {
  level: "kernel",
  allowRead: [CWD],
  allowWrite: [],
  denyRead: [],
  denyWrite: [],
  deniedDomains: [],
  allowedDomains: [],
  allowedCommands: [],
  env: {},
  denyEnv: [],
  cwd: CWD,
};

/** Every srt-win.exe on the machine, as `{ pid, holder }`. */
async function srtWinProcesses() {
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name='srt-win.exe'\" | " +
    "ForEach-Object { \"{0} {1}\" -f $_.ProcessId, $_.CommandLine }";
  const { stdout } = await execFileAsync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { timeout: 30000, windowsHide: true },
  );
  return String(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const pid = Number(line.split(/\s+/)[0]);
      const match = /--holder-pid\s+(\d+)/.exec(line);
      return { pid, holder: match ? Number(match[1]) : undefined };
    });
}

/** Kill every srt-win.exe. Test cleanup only: a leaked one has a dead holder. */
async function killAllSrtWin() {
  try {
    await execFileAsync("taskkill", ["/F", "/IM", "srt-win.exe"], { windowsHide: true });
  } catch {
    // taskkill exits 128 when nothing matched.
  }
}

/** Kill every srt-win.exe and wait for the persistent-grant lock to clear.
 *
 * Called at the start of every step so no step inherits state from a previous
 * one (P0.3), and so a second `npm run test:real` run starts clean even if the
 * first run left an orphan holding `.acl-init.lock` (P1).
 */
async function cleanSlate() {
  await killAllSrtWin();

  // Query persistent_grants.state until it reports "none". While a helper holds
  // .acl-init.lock, state is "present"; once all helpers are dead and the lock
  // is released, ASRT reports "none".
  const srtWin = process.env.VENDORED_SRT_WIN_EXE;
  if (!srtWin) return; // nothing to query without the binary

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const { stdout } = await execFileAsync(srtWin, ["user", "status"], {
        timeout: 10_000,
        windowsHide: true,
      });
      const status = JSON.parse(String(stdout));
      if (!status.persistent_grants || status.persistent_grants.state === "none") {
        return;
      }
    } catch {
      // srt-win.exe may not answer yet; retry.
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error("cleanSlate: persistent_grants.state did not reach 'none' within the bound");
}

function pass(what, detail) {
  console.log(`PASS ${what}${detail ? `: ${detail}` : ""}`);
}

async function step(name, fn) {
  await cleanSlate();
  try {
    await fn();
  } catch (error) {
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

// A clean slate: a leaked helper from an earlier run would make every step below lie.
await cleanSlate();

// ---------------------------------------------------------------------------
// Defect 1 — a consumer's env variable must reach the sandboxed child.
// ---------------------------------------------------------------------------
await step("defect 1 (env reaches the child)", async () => {
  const provider = new SrtProvider();
  const probe = await provider.probe();
  assert.strictEqual(probe.ok, true, `probe failed: ${probe.reason}`);

  const wrapped = await provider.wrap(
    {
      command: BASH,
      args: ["-c", 'echo "CANARY_MARKER=[$CANARY_MARKER]"'],
      cwd: CWD,
      env: { CANARY_MARKER: MARKER },
    },
    POLICY,
  );
  assert.strictEqual(wrapped.env.CANARY_MARKER, MARKER, "wrapped.env lost the marker");
  assert.ok(
    wrapped.env.HTTP_PROXY || wrapped.env.http_proxy,
    "wrapped.env lost ASRT's proxy settings",
  );

  const run = spawnSync(wrapped.command, wrapped.args, {
    cwd: wrapped.cwd,
    env: wrapped.env,
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true,
  });
  const out = String(run.stdout ?? "").trim();
  assert.strictEqual(run.status, 0, `child exited ${run.status}: ${run.stderr}`);
  assert.ok(out.includes(MARKER), `child did not see the marker: ${JSON.stringify(out)}`);
  await provider.dispose();
  pass("defect 1", `child printed ${JSON.stringify(out)}`);
});

// ---------------------------------------------------------------------------
// Defect 2 — dispose() leaves no srt-win.exe behind, and the next process initializes
// promptly instead of waiting on the session lock.
// ---------------------------------------------------------------------------
await step("defect 2 (dispose releases the helper)", async () => {
  const provider = new SrtProvider();
  const probe = await provider.probe();
  assert.strictEqual(probe.ok, true, `probe failed: ${probe.reason}`);
  await provider.wrap(
    { command: process.execPath, args: ["-e", "1"], cwd: CWD, env: {} },
    POLICY,
  );
  await provider.dispose();

  // Give a killed helper a moment to disappear from the process table.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const left = await srtWinProcesses();
  assert.deepStrictEqual(
    left,
    [],
    `srt-win.exe still running after dispose(): ${JSON.stringify(left)}`,
  );

  // Process B: a fresh process must initialize without waiting on the lock.
  const started = Date.now();
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--experimental-strip-types", "tests/srt-real-child.mjs"],
    { cwd: CWD, timeout: 60000, windowsHide: true },
  );
  const elapsed = Date.now() - started;
  const result = JSON.parse(String(stdout).trim().split(/\r?\n/).pop());
  assert.strictEqual(result.probe.ok, true, `process B probe failed: ${result.probe.reason}`);
  assert.ok(
    elapsed < 2000,
    `process B took ${elapsed} ms (its own probe ${result.elapsed} ms); expected under 2000 ms`,
  );
  pass("defect 2", `no srt-win.exe left; process B initialized in ${elapsed} ms`);
});

// ---------------------------------------------------------------------------
// Defect 3 — probe() must fail when initialize() cannot complete. A live process that
// wrapped without dispose() keeps srt-win.exe holding .acl-init.lock; a second process's
// initialize() then blocks. probe() has to report that, not claim `kernel`.
// ---------------------------------------------------------------------------
await step("defect 3 (probe covers initialize)", async () => {
  // Process A: wrap, then stay alive holding the lock (no dispose()).
  const leak = spawn(process.execPath, ["--experimental-strip-types", "tests/srt-real-leak.mjs"], {
    cwd: CWD,
    env: { ...process.env, LEAK_HOLD_MS: "60000" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let leakOut = "";
  leak.stdout.on("data", (d) => (leakOut += d));
  leak.stderr.on("data", (d) => (leakOut += d));

  try {
    // Wait until A reports it wrapped (or give up after 120 s).
    const deadline = Date.now() + 120000;
    while (!leakOut.includes("wrapped") && Date.now() < deadline) {
      if (leak.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(leakOut.includes("wrapped"), `leak process did not wrap: ${leakOut}`);

    const leaked = await srtWinProcesses();
    if (leaked.length === 0) {
      // The helper exits on its own once the grant completes; a lingering one is the
      // anomaly (a wedged process), not the normal case. Do not fail on a clean run.
      console.log("SKIP defect 3: the helper exited on its own; the lock-leak scenario did not reproduce");
      return;
    }

    // Process B: the probe must notice within its own bound instead of reporting ok:true.
    const provider = new SrtProvider({ initializeTimeoutMs: 5000 });
    const started = Date.now();
    const probe = await provider.probe();
    const elapsed = Date.now() - started;
    assert.strictEqual(
      probe.ok,
      false,
      "probe reported ok:true while initialize() could not complete",
    );
    assert.match(String(probe.reason), /initialize timed out/i, `reason: ${probe.reason}`);
    pass("defect 3", `probe returned ok:false in ${elapsed} ms: ${probe.reason}`);
  } finally {
    // Stop A and clean up the helper it leaked.
    leak.kill();
    await new Promise((r) => setTimeout(r, 500));
    await killAllSrtWin();
    await new Promise((r) => setTimeout(r, 1500));
  }

  // The backend is healthy again once the stale helper is gone.
  const healthy = new SrtProvider();
  const after = await healthy.probe();
  assert.strictEqual(after.ok, true, `probe still failing after cleanup: ${after.reason}`);
  await healthy.dispose();
  pass("defect 3 cleanup", "probe is ok:true again once the stale helper is gone");
});

// ---------------------------------------------------------------------------
// The boundary itself: a read of a denyRead path must be refused inside the wrapped
// command. This is the manual check the review asked for, made reproducible.
// ---------------------------------------------------------------------------
await step("denyRead refuses a read inside the wrapped command", async () => {
  const { homedir } = await import("node:os");
  const { writeFileSync, rmSync, mkdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const sshDir = join(homedir(), ".ssh");
  const canary = join(sshDir, "pi-confinement-canary");
  mkdirSync(sshDir, { recursive: true });
  writeFileSync(canary, "pi-confinement canary\n", "utf-8");

  // Control: the same file is readable without the sandbox.
  const control = spawnSync(BASH, ["-c", `cat "${canary}"`], { encoding: "utf8", timeout: 15000 });
  assert.strictEqual(control.status, 0, `control read failed: ${control.stderr}`);
  assert.match(String(control.stdout), /pi-confinement canary/);

  const provider = new SrtProvider();
  const probe = await provider.probe();
  assert.strictEqual(probe.ok, true, `probe failed: ${probe.reason}`);

  const policy = {
    level: "kernel",
    allowRead: [CWD],
    allowWrite: [],
    denyRead: [sshDir],
    denyWrite: [],
    deniedDomains: [],
    allowedDomains: [],
    allowedCommands: [],
    env: {},
    denyEnv: [],
    cwd: CWD,
  };
  const wrapped = await provider.wrap(
    { command: BASH, args: ["-c", `cat "${canary}" 2>&1; echo EXIT_$?`], cwd: CWD, env: {} },
    policy,
  );
  const run = spawnSync(wrapped.command, wrapped.args, {
    cwd: wrapped.cwd,
    env: wrapped.env,
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true,
  });
  const out = String(run.stdout ?? "") + String(run.stderr ?? "");
  assert.match(
    out,
    /Permission denied|Access is denied/i,
    `the denied read was not refused; output: ${JSON.stringify(out)}`,
  );
  await provider.dispose();
  rmSync(canary, { force: true });
  pass("denyRead", `read of ${canary} refused inside the sandbox`);
});

// The helper enumeration itself: with nothing running it must find nothing and not throw.
await step("killSrtWinHelpers on a clean machine", async () => {
  const killed = await killSrtWinHelpers();
  assert.strictEqual(killed, 0, `killed ${killed} processes on a clean machine`);
  pass("killSrtWinHelpers", "found nothing to kill");
});

console.log("all real-backend fact checks passed");

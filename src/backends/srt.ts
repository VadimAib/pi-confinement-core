/**
 * backends/srt.ts — upstream `@anthropic-ai/sandbox-runtime` 0.0.84, exact pin, optional
 * peer dependency resolved with a dynamic `import()`.
 *
 * Kernel level: real filesystem and network boundary via Seatbelt / bubblewrap / Windows
 * restricted token + WFP. On Windows, `windows.srtWin.path` must be set to
 * `VENDORED_SRT_WIN_EXE` — there is no implicit fallback (AGENTS.md Windows facts).
 *
 * ASRT is a "Beta Research Preview" with documented breaking changes (source 70, 72); the
 * seam isolates that churn to this one backend. It is an optional peer: consumers that only
 * need `none` or `policy` do not pull 11.8 MB.
 */

import type {
  SandboxPolicy,
  SandboxProvider,
  SpawnSpec,
  WrappedSpawn,
  Level,
} from "../types.ts";
import { scrubEnv } from "./policy.ts";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ASRT_PACKAGE = "@anthropic-ai/sandbox-runtime";
const ASRT_VERSION = "0.0.84";

/** The srt-win helper path env var. */
const SRT_WIN_PATH_ENV = "VENDORED_SRT_WIN_EXE";

type DependencyCheck = {
  warnings: string[];
  errors: string[];
  reinstallRequired?: string;
  loopbackMismatch?: string;
};

type SrtWinSpawn = { exe: string; prependArgs: readonly string[] };

type AsrtSandboxManager = {
  initialize?: (
    config: unknown,
    askCallback?: unknown,
    enableLogMonitor?: boolean,
    options?: unknown,
  ) => Promise<void> | void;
  wrapWithSandboxArgv?: (
    command: string,
    binShell: string | undefined,
    customConfig: unknown,
    abortSignal: unknown,
    cwd: string,
    options: unknown,
  ) => Promise<{ argv: string[]; env: NodeJS.ProcessEnv }>;
  spawnSandboxed?: unknown;
  /** ASRT's session teardown: releases the session's ACEs and closes the proxies. */
  reset?: () => Promise<void>;
  checkDependenciesAsync?: (
    ripgrepConfig?: { command: string; args?: string[] },
    options?: { windowsBackend?: "mxc" | "srt-win"; windowsMxcSdk?: unknown },
  ) => Promise<DependencyCheck>;
};

type AsrtModule = {
  SandboxManager?: AsrtSandboxManager;
  /** The packaged srt-win.exe path, exported by ASRT 0.0.84. */
  VENDORED_SRT_WIN_EXE?: string;
  /** Resolve a `{ path }` config into the `{ exe, prependArgs }` spawn target. */
  resolveSrtWin?: (cfg?: { path?: string }) => SrtWinSpawn;
  /** Windows-only dependency check that takes an explicit srt-win target. */
  checkWindowsDependenciesAsync?: (opts?: {
    srtWin?: SrtWinSpawn;
  }) => Promise<DependencyCheck>;
  [key: string]: unknown;
};

/**
 * How long `probe()` waits for `initialize()` before calling the backend broken.
 *
 * The healthy case is sub-second once the profile read grant exists (measured: 773 ms for
 * initialize+wrap). The first-ever grant on a machine walks the user profile (measured:
 * 35 566 ms), and the WFP egress verify that runs on the first initialize after an install
 * or a state change measured 182 765 ms on this machine (16 egress probes, each waiting
 * out a blocked connect). A later probe on the same machine measured 646 ms. The bound has
 * to clear the slowest one-time path, so it is 300 s. A wedged `srt-win.exe` never returns
 * at all, which any finite bound catches.
 */
const DEFAULT_INITIALIZE_TIMEOUT_MS = 300_000;

export interface SrtProviderOptions {
  /** Override the ASRT module loader. Tests inject a fake; production uses the real one. */
  loadModule?: () => Promise<AsrtModule>;
  /** How long `probe()` waits for `initialize()`. Defaults to 120 s. */
  initializeTimeoutMs?: number;
  /** Inject a helper lister. Tests use it to simulate late-appearing helpers;
   * production uses the real CIM-based listing inside `srtWinHelperPids`. */
  listHelpers?: () => Promise<number[]>;
}

let asrtModule: AsrtModule | undefined;
let asrtImportError: unknown;
/** Tracks whether SandboxManager.initialize has been called (module scope, one instance). */
let srtInitialized = false;
/**
 * The filesystem and network policy the session was initialized with. ASRT applies grants
 * once, at initialize(); a later wrap cannot change them. A wrap that asks for a different
 * policy would silently run under the old one, so it is refused instead.
 */
let initializedPolicyKey: string | undefined;

/** A stable fingerprint of the fields ASRT applies at session level. */
function policyKey(policy: SandboxPolicy): string {
  return JSON.stringify({
    allowRead: policy.allowRead,
    allowWrite: policy.allowWrite,
    denyRead: policy.denyRead,
    denyWrite: policy.denyWrite,
    allowedDomains: policy.allowedDomains,
    deniedDomains: policy.deniedDomains,
  });
}

/**
 * Load ASRT lazily. Absence is not an error here — probe() reports it so wrapSpawn can
 * fail-closed when the kernel level was requested.
 */
async function loadAsrt(): Promise<AsrtModule> {
  if (asrtModule !== undefined) return asrtModule;
  if (asrtImportError !== undefined) throw asrtImportError;
  try {
    // Dynamic import so the package loads without the optional peer installed.
    asrtModule = (await import(ASRT_PACKAGE)) as AsrtModule;
  } catch (error) {
    asrtImportError = error;
    throw error;
  }
  return asrtModule;
}

/**
 * The srt-win path: an explicit env var wins, else the packaged binary ASRT exports.
 * `resolveSrtWin` requires an explicit path — there is no implicit fallback.
 */
function srtWinPath(mod: AsrtModule): string | undefined {
  return process.env[SRT_WIN_PATH_ENV] ?? mod.VENDORED_SRT_WIN_EXE;
}

/** Resolve the `{ exe, prependArgs }` spawn target, or undefined when unresolvable. */
function resolveSrtWinTarget(mod: AsrtModule): SrtWinSpawn | undefined {
  const path = srtWinPath(mod);
  if (path === undefined || mod.resolveSrtWin === undefined) return undefined;
  try {
    return mod.resolveSrtWin({ path });
  } catch {
    return undefined;
  }
}

/**
 * Always grant read on the Node runtime directory. The sandboxed child runs `node`, and
 * without this grant it cannot read its own executable (phase-0 finding: "Node runs, but
 * only after an explicit read grant on its directory"). A policy that already covers it
 * is left unchanged.
 */
function withNodeRuntime(allowRead: string[]): string[] {
  const nodeDir = normalizeDir(dirname(process.execPath));
  const covered = allowRead.some((p) => {
    const q = normalizeDir(p);
    return q === nodeDir || nodeDir.startsWith(q + "/") || q.startsWith(nodeDir + "/");
  });
  return covered ? allowRead : [...allowRead, nodeDir];
}

function normalizeDir(p: string): string {
  let s = p.replace(/\\/g, "/");
  s = s.replace(/\/{2,}/g, "/");
  if (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

/**
 * Build a command line from an executable and its arguments, quoting each argument so a
 * space or a shell metacharacter survives the `cmd.exe /c` (or `bash -c`) that ASRT wraps
 * it in. An argument made only of safe characters is left bare; anything else is wrapped
 * in double quotes with embedded quotes escaped.
 */
export function toCommandLine(command: string, args: string[]): string {
  return [command, ...args].map(quoteArg).join(" ");
}

const SAFE_ARG = /^[A-Za-z0-9_\-.:/\\=+@]+$/;

function quoteArg(arg: string): string {
  if (arg !== "" && SAFE_ARG.test(arg)) return arg;
  // cmd.exe and POSIX shells both accept a double-quoted argument; escape an embedded
  // double quote and a backslash before it so the value reaches the child unchanged.
  const escaped = arg.replace(/(\\*)"/g, "$1$1\\\"");
  return `"${escaped}"`;
}

/** Translate the portable SandboxPolicy into ASRT's SandboxRuntimeConfig. */
function buildSrtConfig(policy: SandboxPolicy, mod: AsrtModule): unknown {
  // ASRT needs absolute paths. A policy may use "." or a relative entry; resolve it
  // against the policy cwd, otherwise ASRT resolves it against process.cwd() and the
  // sandbox grants the wrong directory (the child then cannot read its own cwd).
  const abs = (p: string): string => {
    if (p === "~") return homedir();
    if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
    if (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p)) return p;
    return resolve(policy.cwd, p);
  };
  // Deny entries are patterns matched against absolute paths at runtime, not paths to
  // stamp. A glob such as `**/.ssh/**` must stay a glob: resolving it against the cwd
  // would anchor it to the project and stop it matching the real `~/.ssh`. Only `~` is
  // expanded; a non-glob deny path is resolved like an allow path.
  const deny = (p: string): string => {
    if (!/[*?]/.test(p)) return abs(p);
    if (p === "~") return homedir();
    if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
    return p;
  };
  const config: Record<string, unknown> = {
    filesystem: {
      allowRead: withNodeRuntime(policy.allowRead.map(abs)),
      allowWrite: policy.allowWrite.map(abs),
      denyRead: policy.denyRead.map(deny),
      denyWrite: policy.denyWrite.map(deny),
    },
    network: {
      allowedDomains: policy.allowedDomains,
      deniedDomains: policy.deniedDomains,
    },
  };

  if (process.platform === "win32") {
    const path = srtWinPath(mod);
    config.windows = {
      backend: "srt-win",
      ...(path ? { srtWin: { path } } : {}),
    };
  }

  return config;
}

/** The first blocking condition in a dependency check, or undefined when it is clean. */
function dependencyCheckFailed(check: DependencyCheck): string | undefined {
  if (check.errors && check.errors.length > 0) {
    return check.errors.join("; ");
  }
  if (check.reinstallRequired) {
    return check.reinstallRequired;
  }
  if (check.loopbackMismatch) {
    return check.loopbackMismatch;
  }
  return undefined;
}

/**
 * The config `probe()` initializes with. Deliberately minimal: the probe proves that
 * `initialize()` completes, not that a particular policy is right. `wrap()` initializes
 * with the real policy afterwards.
 */
function probeConfig(mod: AsrtModule): unknown {
  const config: Record<string, unknown> = {
    filesystem: { allowRead: [], allowWrite: [], denyRead: [], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [] },
  };
  if (process.platform === "win32") {
    const path = srtWinPath(mod);
    config.windows = {
      backend: "srt-win",
      ...(path ? { srtWin: { path } } : {}),
    };
  }
  return config;
}

/**
 * Add the consumer's environment to the wrapped argv as `--env KEY=VALUE` pairs.
 *
 * On Windows `srt-win` builds the child's environment from the `--env` pairs in its own
 * argv, not from the environment it is spawned with: "The command inherits nothing else of
 * this process's environment" (ASRT 0.0.84, `SpawnSandboxedOptions.env`). A variable that
 * is only in the spawn env therefore never reaches the child — measured: `wrapped.env`
 * carried `CANARY_MARKER`, the child printed an empty value.
 *
 * A name ASRT already sets is skipped, case-insensitively (Windows env names are): ASRT's
 * value wins, because the proxy settings are the network boundary. On macOS and Linux the
 * child inherits the spawn env, so the argv is returned unchanged.
 */
function withWindowsEnvPairs(
  argv: string[],
  childEnv: Record<string, string>,
  asrtEnv: Record<string, string>,
): string[] {
  if (process.platform !== "win32") return argv;
  const separator = argv.indexOf("--");
  if (separator < 0) return argv;
  const asrtNames = new Set(Object.keys(asrtEnv).map((name) => name.toUpperCase()));
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(childEnv)) {
    if (asrtNames.has(key.toUpperCase())) continue;
    pairs.push("--env", `${key}=${value}`);
  }
  if (pairs.length === 0) return argv;
  return [...argv.slice(0, separator), ...pairs, ...argv.slice(separator)];
}

type InitOutcome =
  | { kind: "ok" }
  | { kind: "error"; error: unknown }
  | { kind: "timeout" };

/**
 * Race a promise against a timer. The timer is created when the race starts and cleared the
 * moment it settles, so it never outlives the probe.
 *
 * It is deliberately NOT `unref`'d: the timer is the work. An `unref`'d timer lets an
 * otherwise-idle process exit before the probe can report a wedged backend, which turns
 * "probe says the backend is broken" into "the process vanished". A live probe is not an
 * idle daemon, and the timer is gone as soon as the probe returns.
 */
function raceTimeout(work: Promise<void>, ms: number): Promise<InitOutcome> {
  return new Promise((resolveRace) => {
    const timer = setTimeout(() => resolveRace({ kind: "timeout" }), ms);
    work.then(
      () => {
        clearTimeout(timer);
        resolveRace({ kind: "ok" });
      },
      (error: unknown) => {
        clearTimeout(timer);
        resolveRace({ kind: "error", error });
      },
    );
  });
}

/**
 * The `srt-win.exe` helper processes this holder started and that are still running.
 *
 * ASRT spawns them with `--holder-pid <pid>`; the persistent ACL grant one keeps
 * `%LOCALAPPDATA%\sandbox-runtime\.acl-init.lock` for as long as it runs, and it runs on
 * after the Node process that started it is gone (measured: 90 s to several minutes).
 * While it holds the lock, the next process's `initialize()` fails after a 60 s wait.
 *
 * Windows has no `/proc`, so the list comes from CIM. This runs only from `dispose()`.
 */
async function srtWinHelperPids(holderPid: number): Promise<number[]> {
  if (process.platform !== "win32") return [];
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name='srt-win.exe'\" | " +
    `Where-Object { $_.CommandLine -match '--holder-pid\\s+${holderPid}(\\s|$)' ` +
    `-or $_.ParentProcessId -eq ${holderPid} } | ` +
    "ForEach-Object { $_.ProcessId }";
  const { stdout } = await execFileAsync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { timeout: 30_000, windowsHide: true },
  );
  return String(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d+$/.test(line))
    .map(Number);
}

/**
 * Kill the `srt-win.exe` helpers this holder started. Returns how many were killed.
 *
 * Helpers can appear after the first listing (the `acl grant --persistent` helper is
 * spawned by ASRT during `initialize()` and may not show up in CIM immediately). The
 * function therefore loops list → kill → wait → list until the list is empty or a bound
 * is reached. If helpers remain after the bound, it throws: a silent return would leave
 * an orphan holding `.acl-init.lock` and break the next session.
 *
 * `listHelpers` is injected for tests; production uses the real CIM-based listing.
 *
 * Exported for the test that asserts the enumeration works on a real machine; not part of
 * the public barrel.
 */
export async function killSrtWinHelpers(
  holderPid = process.pid,
  listHelpers?: () => Promise<number[]>,
): Promise<number> {
  const list = listHelpers ?? (() => srtWinHelperPids(holderPid));
  const maxIterations = 5;
  const waitMs = 200;
  let totalKilled = 0;

  for (let i = 0; i < maxIterations; i++) {
    const pids = await list();
    if (pids.length === 0) {
      if (i > 0) return totalKilled; // confirmed empty after a kill cycle
      // First listing empty: give late-appearing helpers one chance to show up.
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
        totalKilled++;
      } catch {
        // Already gone between the listing and the kill: nothing to release.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  const remaining = await list();
  if (remaining.length > 0) {
    throw new Error(
      `could not kill srt-win helpers after ${maxIterations} iterations: ${remaining.join(", ")}`,
    );
  }
  return totalKilled;
}

export class SrtProvider implements SandboxProvider {
  readonly name = "srt";
  readonly contractVersion = 2;

  private readonly loadModule: () => Promise<AsrtModule>;
  private readonly initializeTimeoutMs: number;
  private readonly listHelpers: () => Promise<number[]>;
  /** The module this provider loaded, so `dispose()` can reach the same manager. */
  private cachedModule: AsrtModule | undefined;

  constructor(options: SrtProviderOptions = {}) {
    this.loadModule = options.loadModule ?? loadAsrt;
    this.initializeTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
    this.listHelpers = options.listHelpers ?? (() => srtWinHelperPids(process.pid));
  }

  /** Load ASRT once per provider; the default loader caches it process-wide too. */
  private async module(): Promise<AsrtModule> {
    if (this.cachedModule === undefined) {
      this.cachedModule = await this.loadModule();
    }
    return this.cachedModule;
  }

  async probe(): Promise<{ ok: boolean; level: Level; reason?: string }> {
    try {
      const mod = await this.module();
      if (mod.SandboxManager === undefined) {
        return { ok: false, level: "kernel", reason: "ASRT has no SandboxManager export" };
      }

      // Windows: SandboxManager.checkDependenciesAsync reads the srt-win path from the
      // config set by initialize(), which has not run yet. Probe the backend directly with
      // an explicit target instead, otherwise the check always reports "no srt-win path".
      if (process.platform === "win32") {
        const target = resolveSrtWinTarget(mod);
        if (target === undefined) {
          return {
            ok: false,
            level: "kernel",
            reason:
              `no srt-win path: set ${SRT_WIN_PATH_ENV} or install ` +
              `@anthropic-ai/sandbox-runtime with its vendored binary`,
          };
        }
        if (typeof mod.checkWindowsDependenciesAsync !== "function") {
          return {
            ok: false,
            level: "kernel",
            reason: `ASRT ${ASRT_VERSION} has no checkWindowsDependenciesAsync`,
          };
        }
        const check = await mod.checkWindowsDependenciesAsync({ srtWin: target });
        const fail = dependencyCheckFailed(check);
        if (fail) return { ok: false, level: "kernel", reason: fail };
      } else {
        // macOS and Linux: the manager's own check needs no extra path.
        if (typeof mod.SandboxManager.checkDependenciesAsync !== "function") {
          return {
            ok: false,
            level: "kernel",
            reason: `ASRT ${ASRT_VERSION} has no checkDependenciesAsync`,
          };
        }
        const check = await mod.SandboxManager.checkDependenciesAsync();
        const fail = dependencyCheckFailed(check);
        if (fail) return { ok: false, level: "kernel", reason: fail };
      }

      // A live session in this process is already proof that initialize() works.
      if (srtInitialized) return { ok: true, level: "kernel" };

      // Dependencies are not enough. `initialize()` is where the session is actually
      // built: it spawns srt-win.exe, takes `.acl-init.lock`, applies the grants and
      // starts the proxies. A stale srt-win.exe from an earlier process makes it fail
      // after a 60 s lock wait, or hang. A probe that skips it reports `kernel` for a
      // backend that cannot wrap — the failure mode source 14 documents.
      const manager = mod.SandboxManager;
      if (typeof manager.initialize !== "function") {
        return {
          ok: false,
          level: "kernel",
          reason: `ASRT ${ASRT_VERSION} has no SandboxManager.initialize`,
        };
      }

      const outcome = await raceTimeout(
        Promise.resolve(manager.initialize(probeConfig(mod))),
        this.initializeTimeoutMs,
      );

      if (outcome.kind === "timeout") {
        // Cancel the pending initialize so a later wrap is not refused as a conflict.
        // reset() moves ASRT's initialize generation on, which cancels it.
        void Promise.resolve(manager.reset?.()).catch(() => {});
        return {
          ok: false,
          level: "kernel",
          reason:
            `initialize timed out after ${this.initializeTimeoutMs} ms: ` +
            `a stale srt-win.exe may hold the session lock ` +
            `(.acl-init.lock); kill it and probe again`,
        };
      }
      if (outcome.kind === "error") {
        const reason =
          outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
        return { ok: false, level: "kernel", reason: `initialize failed: ${reason}` };
      }

      // The probe session was a throwaway: release it so `wrap()` initializes with the
      // real policy. ASRT applies grants once, so a leftover probe session would make
      // every wrap fail as an initialize conflict.
      try {
        await manager.reset?.();
      } catch {
        // A reset that fails leaves ASRT initialized; wrap() then fails closed with the
        // initialize-conflict error rather than running under the probe policy.
      }
      return { ok: true, level: "kernel" };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        level: "kernel",
        reason: `ASRT ${ASRT_VERSION} unavailable: ${reason}`,
      };
    }
  }

  async wrap(spec: SpawnSpec, policy: SandboxPolicy): Promise<WrappedSpawn> {
    const mod = await this.module();
    const manager = mod.SandboxManager;
    if (manager === undefined) {
      throw new Error(
        `confinement: ASRT ${ASRT_VERSION} has no SandboxManager; cannot wrap at kernel level`,
      );
    }

    const config = buildSrtConfig(policy, mod);
    const key = policyKey(policy);

    // Initialize exactly once. ASRT throws SandboxInitializeConflictError on a second
    // initialize with a different config, so we guard at the seam level.
    if (typeof manager.initialize === "function" && !srtInitialized) {
      try {
        await manager.initialize(config);
      } catch (error) {
        if (error instanceof Error && (error as { code?: string }).code === "initialize_conflict") {
          throw new Error(
            `confinement: ASRT ${ASRT_VERSION} already initialized with a different config`,
          );
        }
        throw error;
      }
      srtInitialized = true;
      initializedPolicyKey = key;
    } else if (initializedPolicyKey !== undefined && initializedPolicyKey !== key) {
      // The session was initialized with another policy. ASRT applies grants once, so this
      // wrap would silently run under the old policy. Refuse instead of lying.
      throw new Error(
        `confinement: ASRT ${ASRT_VERSION} is already initialized with a different policy; ` +
          `one process runs one kernel policy (restart the process to change it)`,
      );
    }

    if (typeof manager.wrapWithSandboxArgv !== "function") {
      throw new Error(
        `confinement: ASRT ${ASRT_VERSION} SandboxManager has no wrapWithSandboxArgv`,
      );
    }

    // wrapWithSandboxArgv returns a Promise — must await. A missing argv means the backend
    // did not wrap the command; fail-closed: throw rather than return an unwrapped command.
    //
    // `wrapWithSandboxArgv` takes a command LINE, not an argv: it returns
    // `[...wrapper, cmd.exe, /d, /s, /c, <line>]` (or `bash -c <line>` on POSIX). Passing
    // only `spec.command` drops `spec.args` and the child runs the bare executable. Build
    // the full line, quoting each argument so a space or a shell metacharacter survives.
    //
    // The policy is applied once at initialize(). Passing it again as per-exec customConfig
    // is rejected on Windows ("Per-exec filesystem.allowRead/allowWrite is not supported on
    // Windows — set them at the session level"), so the per-exec config stays undefined.
    const commandLine = toCommandLine(spec.command, spec.args);
    const result = await manager.wrapWithSandboxArgv(
      commandLine,
      undefined, // binShell: let ASRT pick its default
      undefined, // customConfig: the policy is already applied by initialize()
      undefined, // abortSignal
      spec.cwd,
      {},
    );

    const asrtArgv = result.argv;
    if (!asrtArgv || asrtArgv.length === 0) {
      throw new Error(
        `confinement: ASRT ${ASRT_VERSION} returned empty argv for command "${spec.command}"`,
      );
    }

    // The child's environment, in two steps.
    //
    // 1. What the consumer asked for, scrubbed by the policy: `denyEnv` strips secrets,
    //    `policy.env` overrides. The same `scrubEnv` the policy backend uses, so the two
    //    levels cannot disagree about what the child sees.
    // 2. ASRT's own env on top. ASRT always returns one (proxy settings, git config,
    //    PATH) and its entries must win: the proxy settings are the network boundary.
    const asrtEnv: Record<string, string> = {};
    if (result.env) {
      for (const [key, value] of Object.entries(result.env)) {
        if (value !== undefined) asrtEnv[key] = value;
      }
    }
    const childEnv = scrubEnv(spec.env, policy);
    const env: Record<string, string> = { ...childEnv, ...asrtEnv };

    // On Windows the spawn env is not enough: srt-win builds the child's environment from
    // the `--env` pairs in its argv. Without this the merge above is invisible to the
    // child (measured).
    const argv = withWindowsEnvPairs(asrtArgv, childEnv, asrtEnv);

    const describe = "srt (fs+net)";

    return {
      command: argv[0] ?? spec.command,
      args: argv.slice(1),
      cwd: spec.cwd,
      env,
      describe,
    };
  }

  /**
   * Release the kernel session. Two things outlive the Node process otherwise:
   *
   * 1. `srt-win.exe` helpers. The persistent ACL grant one keeps `.acl-init.lock`, and the
   *    next process's `initialize()` fails after a 60 s lock wait (measured: process A
   *    exits, its srt-win.exe lives on, process B's initialize fails with "init lock ... not
   *    acquired within 60000ms").
   * 2. The session's ACEs and proxy listeners. ASRT's `reset()` releases them.
   *
   * Order matters: kill the helpers first, because `reset()`'s revoke/restore needs the
   * same lock and would otherwise wait 60 s for a process that only exits when this one
   * does.
   */
  async dispose(): Promise<void> {
    const wasInitialized = srtInitialized;
    srtInitialized = false;
    initializedPolicyKey = undefined;

    // Nothing was loaded, so nothing was spawned: there is no helper to kill.
    if (this.cachedModule === undefined && !wasInitialized) return;

    try {
      await killSrtWinHelpers(process.pid, this.listHelpers);
    } catch {
      // Teardown must complete even when the listing or killing fails.
    }

    if (!wasInitialized) return;
    const manager = this.cachedModule?.SandboxManager;
    if (typeof manager?.reset !== "function") return;
    try {
      await manager.reset();
    } catch {
      // Best-effort: a failed reset is reported by the next probe, not by a throw here.
    }
  }
}

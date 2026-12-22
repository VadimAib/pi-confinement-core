/**
 * types.ts — the public contract of pi-confinement-core.
 *
 * Three exports, no more: `wrapSpawn`, `loadPolicy`, and the types. Every additional
 * export is a compatibility promise to every consumer.
 */

export type Level = "none" | "policy" | "kernel";

/** A spawn request, before confinement is applied. */
export interface SpawnSpec {
  /** The executable to run. */
  command: string;
  /** Arguments passed to the executable. */
  args: string[];
  /** Working directory of the child. */
  cwd: string;
  /** Environment of the child. */
  env: Record<string, string>;
}

/**
 * A spawn request the OS will confine, plus a human-readable level description that the
 * consumer puts in the wake message and the status line, e.g. `srt (fs+net)`.
 */
export interface WrappedSpawn extends SpawnSpec {
  /** "none" | "policy" | "srt (fs+net)" — goes into the wake message and status line. */
  describe: string;
}

/**
 * A sandbox provider: probe, wrap, dispose. Fail-closed — a failed probe throws.
 *
 * `dispose()` is part of the contract because a kernel backend holds resources that
 * outlive the session: ASRT's `srt-win.exe` helper keeps the session lock
 * (`%LOCALAPPDATA%\sandbox-runtime\.acl-init.lock`) after the Node process is gone, and the
 * next process's `initialize()` then fails after a 60 s lock wait. A resource that must be
 * released belongs in the contract, not in a side channel.
 */
export interface SandboxProvider {
  readonly name: string;
  readonly contractVersion: 2;
  probe(): Promise<{ ok: boolean; level: Level; reason?: string }>;
  wrap(spec: SpawnSpec, policy: SandboxPolicy): Promise<WrappedSpawn>;
  /**
   * Release everything the provider holds outside this process: kernel grants, proxy
   * listeners, helper processes. Idempotent, and safe to call before any `wrap()`.
   *
   * Best-effort by design: it does not throw, because it runs on shutdown paths where a
   * throw would abandon the rest of the teardown. A caller that needs to know whether the
   * release succeeded probes again afterwards.
   */
  dispose(): Promise<void>;
}

/**
 * The confinement policy. One policy file, two consumers (pi-bg-job and pi-agent-brief)
 * read the same shape via `compat.ts`.
 *
 * `level` selects the backend. `allowRead`/`allowWrite`/`denyRead`/`denyWrite` are the
 * filesystem boundary (kernel level). `allowedDomains` is the network allowlist.
 * `allowedCommands` is a pre-flight command check (policy level).
 *
 * `env` is a set of overrides applied on top of the child's inherited environment.
 * `denyEnv` lists name patterns to strip (secrets, tokens, keys) before overrides apply.
 * `cwd` confines the child's working directory.
 */
export interface SandboxPolicy {
  level: Level;
  /** Paths the child may read (prefix or glob). */
  allowRead: string[];
  /** Paths the child may write (prefix or glob). */
  allowWrite: string[];
  /** Paths the child may never read (prefix or glob). Takes precedence over allowRead. */
  denyRead: string[];
  /** Paths the child may never write (prefix or glob). Takes precedence over allowWrite. */
  denyWrite: string[];
  /** Domains the child may never contact. Takes precedence over allowedDomains. */
  deniedDomains: string[];
  /** Domains the child may contact. Empty = deny all network. */
  allowedDomains: string[];
  /** Commands the child may run (pre-flight check, policy level). */
  allowedCommands: string[];
  /** Environment variables forced into the child (overrides). */
  env: Record<string, string>;
  /** Environment variable name patterns to strip from the child (secrets, tokens, keys). */
  denyEnv: string[];
  /** Confine the child's cwd to this directory. */
  cwd: string;
}

/** Default policy: nothing allowed, advisory level. */
export const DEFAULT_POLICY: SandboxPolicy = {
  level: "none",
  allowRead: [],
  allowWrite: [],
  denyRead: [],
  denyWrite: [],
  deniedDomains: [],
  allowedDomains: [],
  allowedCommands: [],
  env: {},
  denyEnv: [
    "*TOKEN*",
    "*KEY*",
    "*SECRET*",
    "*PASSWORD*",
    "AWS_*",
    "GITHUB_*",
    "HEROKU_*",
  ],
  cwd: process.cwd(),
};

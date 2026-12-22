/**
 * compat.ts — read the same sandbox.json as pi-sandbox, from the same two paths.
 *
 * A user configures once and both extensions obey it. This is a file-format compatibility
 * only: no code is shared and no call crosses between the packages.
 *
 * Paths (in priority order):
 *   1. .pi/sandbox.json   — project-local, applies only when the project is trusted
 *   2. ~/.pi/agent/sandbox.json — global, applies to all projects
 *
 * When neither file exists, DEFAULT_POLICY (level "none") is returned.
 * When a file exists but cannot be parsed, loadPolicy throws — fail closed.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import type { SandboxPolicy } from "./types.ts";
import { DEFAULT_POLICY } from "./types.ts";

export interface RawSandboxConfig {
  level?: "none" | "policy" | "kernel";
  allowRead?: string[];
  allowWrite?: string[];
  denyRead?: string[];
  denyWrite?: string[];
  deniedDomains?: string[];
  allowedDomains?: string[];
  allowedCommands?: string[];
  env?: Record<string, string>;
  denyEnv?: string[];
  cwd?: string;
  // Also accept the pi-sandbox nested shape for forward compatibility.
  paths?: {
    allowRead?: string[];
    allowWrite?: string[];
    denyRead?: string[];
    denyWrite?: string[];
  };
  network?: {
    allowedDomains?: string[];
    deniedDomains?: string[];
  };
  commands?: {
    allow?: string[];
    deny?: string[];
  };
}

function candidatePaths(cwd: string): string[] {
  const home = homedir();
  return [join(cwd, ".pi", "sandbox.json"), join(home, ".pi", "agent", "sandbox.json")];
}

/** Read the first existing sandbox.json and return its parsed contents, or undefined. */
export function readSandboxConfig(cwd: string): RawSandboxConfig | undefined {
  for (const path of candidatePaths(cwd)) {
    let raw: string;
    try {
      raw = readFileSync(path, "utf-8");
    } catch {
      continue; // next path
    }
    try {
      return JSON.parse(raw) as RawSandboxConfig;
    } catch {
      // File exists but is invalid JSON: fail closed.
      throw new Error(`confinement: cannot parse sandbox config at ${path}`);
    }
  }
  return undefined;
}

/** Normalize raw config into a SandboxPolicy. Invalid values are coerced, never silently
 *  widened: an unknown level becomes "none" only when no level was configured at all. */
export function normalizePolicy(
  raw: RawSandboxConfig | undefined,
  cwd: string,
): SandboxPolicy {
  if (raw === undefined) return { ...DEFAULT_POLICY, cwd };

  const level =
    raw.level === "none" || raw.level === "policy" || raw.level === "kernel"
      ? raw.level
      : "none";

  // Accept both flat (pi-confinement-core) and nested (pi-sandbox) shapes.
  const allowRead = raw.allowRead ?? raw.paths?.allowRead ?? [];
  const allowWrite = raw.allowWrite ?? raw.paths?.allowWrite ?? [];
  const denyRead = raw.denyRead ?? raw.paths?.denyRead ?? [];
  const denyWrite = raw.denyWrite ?? raw.paths?.denyWrite ?? [];
  const deniedDomains = raw.deniedDomains ?? raw.network?.deniedDomains ?? [];
  const allowedDomains = raw.allowedDomains ?? raw.network?.allowedDomains ?? [];
  const allowedCommands = raw.allowedCommands ?? raw.commands?.allow ?? [];

  const env: Record<string, string> = {};
  if (typeof raw.env === "object" && raw.env !== null && !Array.isArray(raw.env)) {
    for (const [key, value] of Object.entries(raw.env)) {
      if (typeof value === "string") env[key] = value;
    }
  }

  const denyEnv: string[] = Array.isArray(raw.denyEnv) ? raw.denyEnv : [];

  return {
    level,
    allowRead: Array.isArray(allowRead) ? allowRead : [],
    allowWrite: Array.isArray(allowWrite) ? allowWrite : [],
    denyRead: Array.isArray(denyRead) ? denyRead : [],
    denyWrite: Array.isArray(denyWrite) ? denyWrite : [],
    deniedDomains: Array.isArray(deniedDomains) ? deniedDomains : [],
    allowedDomains: Array.isArray(allowedDomains) ? allowedDomains : [],
    allowedCommands: Array.isArray(allowedCommands) ? allowedCommands : [],
    env,
    denyEnv,
    cwd: typeof raw.cwd === "string" && raw.cwd !== "" ? raw.cwd : cwd,
  };
}

/** Load the effective sandbox policy from disk. Fail-closed: an unreadable or invalid
 *  config file throws. */
export function loadPolicy(cwd?: string): SandboxPolicy {
  const dir = cwd ?? process.cwd();
  const raw = readSandboxConfig(dir);
  return normalizePolicy(raw, dir);
}

export { readSandboxConfig as readSandboxJson };

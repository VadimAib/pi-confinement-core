/**
 * policy.ts — `loadPolicy`: load and validate a SandboxPolicy.
 *
 * Reads a JSON config file. Default locations (pi-sandbox compatible, one config for two
 * consumers — see compat.ts):
 *   1. `~/.pi/agent/sandbox.json`
 *   2. `.pi/sandbox.json` (relative to cwd)
 *
 * A missing config file returns `DEFAULT_POLICY` (level `none`). A malformed or
 * fail-unsafe config throws — fail-closed applies to the policy too: a variable that is
 * set but unreadable is an error, never "no policy".
 */

import { DEFAULT_POLICY } from "./types.ts";
import type { SandboxPolicy } from "./types.ts";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function parsePolicy(raw: string, path: string, cwd: string): SandboxPolicy {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`confinement: policy at ${path} is not valid JSON: ${reason}`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`confinement: policy at ${path} must be a JSON object`);
  }
  const record = parsed as Record<string, unknown>;

  const level = record.level;
  if (level !== "none" && level !== "policy" && level !== "kernel") {
    throw new Error(
      `confinement: policy at ${path} has invalid level ${JSON.stringify(level)}, ` +
        `expected "none" | "policy" | "kernel"`,
    );
  }

  const arrayOfStrings = (key: string): string[] => {
    const value = record[key];
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
      throw new Error(`confinement: policy at ${path}.${key} must be an array of strings`);
    }
    return value as string[];
  };

  const env = record.env;
  if (env !== undefined && env !== null && (typeof env !== "object" || Array.isArray(env))) {
    throw new Error(`confinement: policy at ${path}.env must be an object`);
  }

  const deniedDomains = arrayOfStrings("deniedDomains");

  const denyEnv = record.denyEnv;
  if (denyEnv !== undefined && denyEnv !== null) {
    if (!Array.isArray(denyEnv) || !denyEnv.every((v) => typeof v === "string")) {
      throw new Error(`confinement: policy at ${path}.denyEnv must be an array of strings`);
    }
  }

  return {
    level: level as SandboxPolicy["level"],
    allowRead: arrayOfStrings("allowRead"),
    allowWrite: arrayOfStrings("allowWrite"),
    denyRead: arrayOfStrings("denyRead"),
    denyWrite: arrayOfStrings("denyWrite"),
    deniedDomains,
    allowedDomains: arrayOfStrings("allowedDomains"),
    allowedCommands: arrayOfStrings("allowedCommands"),
    env: (env ?? {}) as Record<string, string>,
    denyEnv: (denyEnv ?? []) as string[],
    cwd:
      typeof record.cwd === "string" && record.cwd !== ""
        ? (record.cwd as string)
        : cwd,
  };
}

/**
 * Load a SandboxPolicy from a directory. Looks for `<cwd>/.pi/sandbox.json` then
 * `~/.pi/agent/sandbox.json` (project-local first, global fallback). The argument is a
 * directory (cwd), not a file path; with no argument, `process.cwd()` is used.
 *
 * Fail-closed: a config file that exists but is unreadable or malformed throws. We do not
 * fall through to the next location or silently degrade to "none" — an unreadable policy is
 * an error, never "no policy".
 */
export async function loadPolicy(cwd?: string): Promise<SandboxPolicy> {
  const dir = cwd ?? process.cwd();
  const home = homedir();
  const paths = [
    join(dir, ".pi", "sandbox.json"),
    ...(home ? [join(home, ".pi", "agent", "sandbox.json")] : []),
  ];

  for (const path of paths) {
    if (!existsSync(path)) continue;
    let raw: string;
    try {
      raw = readFileSync(path, "utf-8");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`confinement: cannot read policy at ${path}: ${reason}`);
    }
    return parsePolicy(raw, path, dir);
    // Note: we return on the first existing file. If it exists but is malformed, parsePolicy
    // throws — fail-closed, we do not silently fall through to the next location.
  }

  // No config file at either location: default policy (level none, advisory).
  return { ...DEFAULT_POLICY, cwd: dir };
}

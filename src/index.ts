/**
 * index.ts — public barrel of pi-confinement-core.
 *
 * Exports: `wrapSpawn`, `loadPolicy`, `probePolicy`, `shutdown`, `readSandboxJson`,
 * `DEFAULT_POLICY`, `registry`, and the types (`Level`, `SpawnSpec`, `WrappedSpawn`,
 * `SandboxProvider`, `SandboxPolicy`). `wrapSpawn`/`loadPolicy`/types are stable; the
 * rest are supported compatibility exports. Every export is a compatibility promise to
 * every consumer.
 */

export { wrapSpawn, probePolicy, shutdown } from "./seam.ts";
export { loadPolicy } from "./policy.ts";
export { readSandboxConfig as readSandboxJson } from "./compat.ts";
export type {
  Level,
  SpawnSpec,
  WrappedSpawn,
  SandboxProvider,
  SandboxPolicy,
} from "./types.ts";
export { DEFAULT_POLICY } from "./types.ts";
export { registry } from "./registry.ts";

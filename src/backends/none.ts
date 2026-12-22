/**
 * backends/none.ts — passthrough backend. The default when nothing is configured.
 *
 * No confinement, no overhead beyond the registry lookup. Reports `describe: "none"`.
 */

import type {
  SandboxPolicy,
  SandboxProvider,
  SpawnSpec,
  WrappedSpawn,
  Level,
} from "../types.ts";

export class NoneProvider implements SandboxProvider {
  readonly name = "none";
  readonly contractVersion = 2;

  async probe(): Promise<{ ok: boolean; level: Level; reason?: string }> {
    return { ok: true, level: "none" };
  }

  async wrap(spec: SpawnSpec, _policy: SandboxPolicy): Promise<WrappedSpawn> {
    return {
      ...spec,
      describe: "none",
    };
  }

  /** Nothing is held outside this process at level "none". */
  async dispose(): Promise<void> {}
}

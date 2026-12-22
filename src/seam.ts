/**
 * seam.ts — `wrapSpawn`, the only function a consumer calls.
 *
 * Resolves the provider for the policy's level, probes it (fail-closed: a failed probe
 * throws, never falls back to running unsandboxed), and wraps the spawn spec. Every
 * `WrappedSpawn` carries `describe`, which the consumer puts in the wake message.
 *
 * Fail-closed is the rule `pi-agent-brief` already applies to its rules file: "a variable
 * that is set but unreadable is an error, never 'no rules'". Source 44 states the same:
 * "functionally probed, fail-closed".
 */

import { registry } from "./registry.ts";
import type {
  Level,
  SandboxPolicy,
  SandboxProvider,
  SpawnSpec,
  WrappedSpawn,
} from "./types.ts";

const PROVIDER_FOR_LEVEL: Record<Level, string> = {
  none: "none",
  policy: "policy",
  kernel: "srt",
};

/** Create a backend provider by name. The srt backend is optional and self-registers. */
async function createProvider(
  name: string,
): Promise<SandboxProvider | undefined> {
  switch (name) {
    case "none":
      return new ((await import("./backends/none.ts")).NoneProvider)();
    case "policy":
      return new ((await import("./backends/policy.ts")).PolicyProvider)();
    case "srt":
      return new ((await import("./backends/srt.ts")).SrtProvider)();
    default:
      return undefined;
  }
}

/**
 * Resolve the provider for a policy level, registering it in the process-wide registry
 * so all copies of the library share one instance.
 */
async function resolveProvider(level: Level): Promise<SandboxProvider> {
  const name = PROVIDER_FOR_LEVEL[level];
  let provider = registry.get(name);
  if (provider === undefined) {
    provider = await createProvider(name);
    if (provider === undefined) {
      throw new Error(`confinement: unknown backend "${name}" for level "${level}"`);
    }
    registry.register(provider);
  }
  return provider;
}

/**
 * Probe the backend for a policy without spawning anything. Answers the question
 * "is this level actually enforced?" — the same probe `wrapSpawn` runs, exposed so a
 * status line or a canary can ask it without paying for a spawn.
 *
 * Fail-closed: a backend that cannot prove it enforces reports `ok: false` with a reason.
 */
export async function probePolicy(
  policy: SandboxPolicy,
): Promise<{ ok: boolean; level: Level; reason?: string }> {
  const provider = await resolveProvider(policy.level);
  return provider.probe();
}

/**
 * Release every registered provider. Call it on session shutdown.
 *
 * The kernel backend leaves `srt-win.exe` holding `%LOCALAPPDATA%\sandbox-runtime\.acl-init.lock`
 * after the Node process is gone, and the next process's `initialize()` then fails after a
 * 60 s lock wait (measured). `dispose()` is on the provider contract; this is how a consumer
 * that only ever calls `wrapSpawn` reaches it.
 *
 * Best-effort: one provider that fails to release does not stop the others. The cached
 * probe results are dropped, because they describe a session that no longer exists.
 */
export async function shutdown(): Promise<void> {
  const names = registry.names;
  for (const name of names) {
    const provider = registry.get(name);
    if (provider === undefined) continue;
    try {
      await provider.dispose();
    } catch {
      // Teardown must complete.
    }
    registry.clearProbe(name);
  }
}

/**
 * Wrap a spawn request under a policy. The only function a consumer calls.
 *
 * Throws when the configured backend fails `probe()`. Never falls back to running
 * unsandboxed.
 *
 * @example
 * ```ts
 * import { wrapSpawn, loadPolicy } from "pi-confinement-core";
 * const policy = await loadPolicy();
 * const spec = await wrapSpawn({ command, args, cwd, env }, policy);
 * spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env });
 * ```
 */
export async function wrapSpawn(
  spec: SpawnSpec,
  policy: SandboxPolicy,
): Promise<WrappedSpawn> {
  const provider = await resolveProvider(policy.level);

  // Probe: fail-closed. Cache only a SUCCESS: a transient failure (a stale helper holding
  // the session lock, say) must be retried on the next spawn, not cached into a permanent
  // "kernel is broken" for the life of the process.
  const cached = registry.getProbe(provider.name);
  let probe: { ok: boolean; level: Level; reason?: string };
  if (cached !== undefined) {
    probe = cached;
  } else {
    probe = await provider.probe();
    if (probe.ok) registry.setProbe(provider.name, probe);
  }

  if (!probe.ok) {
    throw new Error(
      `confinement: backend "${provider.name}" (level "${policy.level}") failed probe: ` +
        (probe.reason ?? "unknown reason") +
        ". Refusing to run unsandboxed.",
    );
  }

  const wrapped = await provider.wrap(spec, policy);
  return {
    ...wrapped,
    describe: wrapped.describe ?? `${provider.name} (${probe.level})`,
  };
}

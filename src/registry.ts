/**
 * registry.ts — process-wide singleton for pi-confinement-core.
 *
 * Two copies of this library can be loaded at once (each extension may bundle its own).
 * A process-global registry keyed by Symbol.for("pi-confinement-core") makes them share
 * one instance, the same trick Symbol.for("react.element") uses. The registry carries
 * contractVersion; a copy that finds a different version refuses rather than silently
 * disagreeing. That is fail-closed applied to the seam itself.
 *
 * ASRT binds a proxy on one of ten ports (60080-60089), so two independent instances on
 * one machine collide. One process-wide provider is also the only way to run more than
 * one sandboxed job at a time.
 */

import type { Level, SandboxProvider } from "./types.ts";

/**
 * Bumped to 2 when `dispose()` joined the `SandboxProvider` contract. Two copies of the
 * library that disagree on this number refuse to share a process: a copy that never calls
 * `dispose()` would leave `srt-win.exe` holding the session lock for the other copy.
 */
export const CONTRACT_VERSION = 2;
export const CORE_SYMBOL = Symbol.for("pi-confinement-core");

interface Slot {
  contractVersion: number;
  /** Providers keyed by backend name. */
  providers: Map<string, SandboxProvider>;
  /** Cached probe results keyed by backend name. */
  probes: Map<string, { ok: boolean; level: Level; reason?: string }>;
}

function slotKey(): symbol {
  return CORE_SYMBOL;
}

function getOrCreateSlot(): Slot {
  const stored = (globalThis as unknown as { [key: symbol]: Slot | undefined })[slotKey()];
  if (stored !== undefined) {
    if (stored.contractVersion !== CONTRACT_VERSION) {
      throw new Error(
        `pi-confinement-core contract version mismatch: ` +
          `loaded ${stored.contractVersion}, expected ${CONTRACT_VERSION}. ` +
          `Two incompatible copies cannot share one process.`,
      );
    }
    return stored;
  }
  const slot: Slot = {
    contractVersion: CONTRACT_VERSION,
    providers: new Map(),
    probes: new Map(),
  };
  (globalThis as unknown as { [key: symbol]: Slot })[slotKey()] = slot;
  return slot;
}

/** The process-wide registry singleton. */
export const registry = {
  /** Register (or replace) a provider under its backend name. Idempotent per name. */
  register(provider: SandboxProvider): void {
    const slot = getOrCreateSlot();
    slot.providers.set(provider.name, provider);
    slot.probes.delete(provider.name); // a new provider invalidates its cached probe
  },

  /** Get a registered provider by name. */
  get(name: string): SandboxProvider | undefined {
    return getOrCreateSlot().providers.get(name);
  },

  /** Get a cached probe result, if any. */
  getProbe(
    name: string,
  ): { ok: boolean; level: Level; reason?: string } | undefined {
    return getOrCreateSlot().probes.get(name);
  },

  /** Cache a probe result. */
  setProbe(
    name: string,
    result: { ok: boolean; level: Level; reason?: string },
  ): void {
    getOrCreateSlot().probes.set(name, result);
  },

  /** Drop a cached probe result, so the next wrap re-probes the backend. */
  clearProbe(name: string): void {
    getOrCreateSlot().probes.delete(name);
  },

  /** Test-only: drop every provider and probe, restoring a clean slate.
   *  Not part of the public barrel; imported directly from this module in tests. */
  clearAll(): void {
    const slot = getOrCreateSlot();
    slot.providers.clear();
    slot.probes.clear();
  },

  /** The contract version this copy of the library implements. */
  get contractVersion(): number {
    return CONTRACT_VERSION;
  },

  /** The names of currently registered providers. */
  get names(): string[] {
    return Array.from(getOrCreateSlot().providers.keys());
  },
};

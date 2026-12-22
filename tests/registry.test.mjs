import assert from "node:assert/strict";
import { registry, CONTRACT_VERSION, CORE_SYMBOL } from "../src/registry.ts";

// contractVersion is 2: dispose() joined the provider contract
assert.strictEqual(CONTRACT_VERSION, 2);
// the symbol is the well-known global symbol
assert.strictEqual(CORE_SYMBOL, Symbol.for("pi-confinement-core"));

// initially empty
assert.deepStrictEqual(registry.names, []);

// register a provider
class FakeProvider {
  name = "fake";
  contractVersion = 2;
  probe = async () => ({ ok: true, level: "none" });
  wrap = async (spec) => ({ ...spec, describe: "fake" });
  dispose = async () => {};
}
const p1 = new FakeProvider();
registry.register(p1);
assert.strictEqual(registry.get("fake"), p1);
assert.deepStrictEqual(registry.names, ["fake"]);

// registering again under same name is idempotent
const p2 = new FakeProvider();
registry.register(p2);
assert.strictEqual(registry.get("fake"), p2);
assert.deepStrictEqual(registry.names, ["fake"]);

// unknown name returns undefined
assert.strictEqual(registry.get("nope"), undefined);

// probe cache round-trip
registry.setProbe("fake", { ok: true, level: "none" });
assert.deepStrictEqual(registry.getProbe("fake"), { ok: true, level: "none" });

console.log("ok - registry singleton");

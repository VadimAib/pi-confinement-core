import assert from "node:assert/strict";
import { SrtProvider } from "../src/backends/srt.ts";

// The srt backend is an optional peer. This file is headless: it drives the backend with a
// fake ASRT module, so `npm test` never spawns srt-win.exe, never takes the session lock,
// and never depends on the machine's install state. The real backend is covered by
// `npm run test:real` (tests/srt-real.mjs).
//
// The probe has two paths and both are asserted here:
//   - with an srt-win path (env var or the packaged constant) it must pass;
//   - without one it must fail with a reason that names the missing path.

function fakeAsrt({ vendored, checkResult } = {}) {
  return {
    VENDORED_SRT_WIN_EXE: vendored,
    resolveSrtWin: (cfg) => ({ exe: cfg.path, prependArgs: [] }),
    checkWindowsDependenciesAsync: async () => checkResult ?? { warnings: [], errors: [] },
    SandboxManager: {
      initialize: async () => {},
      reset: async () => {},
      wrapWithSandboxArgv: async () => ({ argv: ["wrapped"], env: {} }),
    },
  };
}

const provider = new SrtProvider({ loadModule: async () => fakeAsrt({ vendored: "C:\\fake\\srt-win.exe" }) });
assert.strictEqual(provider.name, "srt");
assert.strictEqual(provider.contractVersion, 2);

const savedEnv = process.env.VENDORED_SRT_WIN_EXE;
try {
  // ---- with a path: probe passes ----
  delete process.env.VENDORED_SRT_WIN_EXE;
  {
    const p = new SrtProvider({
      loadModule: async () => fakeAsrt({ vendored: "C:\\fake\\srt-win.exe" }),
    });
    const result = await p.probe();
    assert.deepStrictEqual(
      result,
      { ok: true, level: "kernel" },
      "with an srt-win path the probe must pass",
    );
    await p.dispose();
  }

  // ---- the env var wins over the packaged constant ----
  {
    process.env.VENDORED_SRT_WIN_EXE = "C:\\from-env\\srt-win.exe";
    let seen;
    const p = new SrtProvider({
      loadModule: async () => ({
        ...fakeAsrt({ vendored: "C:\\packaged\\srt-win.exe" }),
        resolveSrtWin: (cfg) => {
          seen = cfg.path;
          return { exe: cfg.path, prependArgs: [] };
        },
      }),
    });
    const result = await p.probe();
    assert.strictEqual(result.ok, true);
    assert.strictEqual(seen, "C:\\from-env\\srt-win.exe", "the env var must win");
    await p.dispose();
  }

  // ---- without a path: probe fails, and the reason names the missing path ----
  {
    delete process.env.VENDORED_SRT_WIN_EXE;
    const p = new SrtProvider({ loadModule: async () => fakeAsrt({ vendored: undefined }) });
    const result = await p.probe();
    assert.strictEqual(result.ok, false, "without an srt-win path the probe must fail");
    assert.strictEqual(result.level, "kernel");
    assert.match(
      String(result.reason),
      /srt-win path/i,
      `the reason must name the missing path, got: ${result.reason}`,
    );
    await p.dispose();
  }

  // ---- a dependency error is a failed probe, and the message is carried through ----
  {
    const p = new SrtProvider({
      loadModule: async () =>
        fakeAsrt({
          vendored: "C:\\fake\\srt-win.exe",
          checkResult: { warnings: [], errors: ["sandbox user not provisioned"] },
        }),
    });
    const result = await p.probe();
    assert.strictEqual(result.ok, false, "a dependency error must fail the probe");
    assert.match(String(result.reason), /not provisioned/);
    await p.dispose();
  }

  // ---- loopbackMismatch is a failed probe too (review item 2) ----
  {
    const p = new SrtProvider({
      loadModule: async () =>
        fakeAsrt({
          vendored: "C:\\fake\\srt-win.exe",
          checkResult: {
            warnings: [],
            errors: ["loopback mode mismatch"],
            loopbackMismatch: "loopback mode mismatch",
          },
        }),
    });
    const result = await p.probe();
    assert.strictEqual(result.ok, false, "a loopback mismatch must fail the probe");
    assert.match(String(result.reason), /loopback/i);
    await p.dispose();
  }
} finally {
  if (savedEnv === undefined) delete process.env.VENDORED_SRT_WIN_EXE;
  else process.env.VENDORED_SRT_WIN_EXE = savedEnv;
}

console.log("ok - srt backend probe is well-shaped, with and without an srt-win path");

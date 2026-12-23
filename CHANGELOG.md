# Changelog

## 1.0.0 — stable

First stable release. The public API is fixed: `wrapSpawn`, `loadPolicy` and the
`SandboxProvider` contract (`probe` / `wrap` / `dispose`, `contractVersion 2`) will not
change without a new major release. The surface is documented in the README ("API").
Levels `none`, `policy`, `kernel` are fixed; `vm` is out of scope.

Consumers currently on `^0.1.0` will not pick this up automatically — bump to `^1.0.0`
to adopt. No API change is required: every export used by `pi-confinement` and
`pi-agent-brief` is present and behaves the same.

### Upgrading from 0.x → 1.0.0

No code changes are required. The public API is unchanged:

```diff
- "pi-confinement-core": "^0.1.0"
+ "pi-confinement-core": "^1.0.0"
```

Run your consumer's `typecheck` and `test` after bumping. The `SandboxProvider`
contract (`probe` / `wrap` / `dispose`, `contractVersion 2`) is frozen: future
backward-incompatible changes require a new major release.

### Fixed (helper lifecycle — P0.1/P0.3/P1)

- **`srt.ts`: `dispose()` does not kill late-appearing srt-win helpers (P0.1).**
  `killSrtWinHelpers` now loops `list → kill → wait(200 ms) → list` (up to 5 iterations).
  An empty first listing triggers one more wait-and-re-list to catch late helpers. If
  helpers remain after the bound it throws: `could not kill srt-win helpers after 5
  iterations: ...`. `SrtProviderOptions.listHelpers` is injected so the retry is
  unit-testable without a real machine.
- **`tests/srt-real.mjs`: no step isolation (P0.3).** `cleanSlate()` now runs at the start
  of every `step()`: `taskkill /F /IM srt-win.exe` plus a wait for
  `persistent_grants.state === "none"` (bound 120 s). denyRead no longer inherits state
  from defect 1/2/3.
- **`npm run test:real` idempotency (P1).** With P0.1 + P0.3 the second consecutive run no
  longer fails on denyRead with `acl grant --persistent exited 1`. Two consecutive runs
  both PASS on a clean machine (verified 2026-12-22).

### Fixed (review P0)

1. **`srt.ts`: `wrapWithSandboxArgv` was not awaited.** ASRT returns
   `Promise<{ argv, env }>`; the local type declared a synchronous return, which hid the
   bug from `tsc`. The call is now awaited, the type is `Promise<...>`, and an empty
   `argv` throws instead of falling back to the unwrapped command. Fail-closed.
2. **`srt.ts`: `probe()` could not pass on Windows.** `checkDependenciesAsync()` was called
   without the srt-win path, so the helper was never found. The probe now resolves the path
   (`VENDORED_SRT_WIN_EXE` env var, else the packaged constant) and calls
   `checkWindowsDependenciesAsync({ srtWin })`. `errors`, `reinstallRequired` and
   `loopbackMismatch` are all treated as a failed probe.
3. **`types.ts` + `srt.ts`: the policy could not deny a read.** `SandboxPolicy` gained
   `denyRead` and `denyWrite` (and `deniedDomains`); `buildSrtConfig` passes all four
   filesystem lists and both network lists to ASRT instead of hard-coded `[]`.
4. **`policy.ts`: `scrubEnv` dropped the whole environment.** The model is now: `env` is a
   set of overrides, `denyEnv` is a list of name patterns to strip (secrets, tokens, keys).
   `DEFAULT_POLICY.denyEnv` carries safe defaults (`*TOKEN*`, `*KEY*`, `AWS_*`, ...). PATH
   and HOME survive; a command without them could not run.
5. **`policy.ts`: `commandAllowed` was bypassable (CVE-2026-54090).** The command line is
   now matched quote-aware: a shell separator outside quotes (`;`, `|`, `&`, `` ` ``,
   `$(`, newline) breaks the match, while a separator inside a quoted argument is a
   literal token. `git *` no longer matches `git status; rm -rf /`.
6. **`srt.ts`: `initialize` ran on every wrap.** `isInitialized` does not exist on
   `SandboxManager`; the guard was always true. A module-level flag now initializes once,
   `SandboxInitializeConflictError` is translated to a clear message, and a later wrap with
   a different policy is refused rather than silently running under the old one.
7. **`killTree` removed from the contract.** `srt-win` inserts a process above the shell
   (verified: `srt-win.exe -> cmd.exe -> bash.exe`), but `wrapSpawn` returns before the
   spawn, so it cannot fill a `killTree(pid)`. The consumer already holds the wrapper's pid
   (`child.pid`), and a tree-kill on it reaches the shell. Documented in the README.
8. **`package.json`.** Added `peerDependenciesMeta` (the ASRT peer is optional) and
   `files` (so `tests/` is not published). `main`/`exports` still point at `src/index.ts`;
   the README states that consumers run under Pi, which strips types.

### Added

- `dispose()` on `SandboxProvider` (contract version 2). ASRT's `srt-win.exe` helper keeps
  `%LOCALAPPDATA%\sandbox-runtime\.acl-init.lock` after the Node process is gone; the next
  process's `initialize()` then waits out the lock. `dispose()` releases it.
- `probe()` now covers `initialize()`, so a backend that cannot build a session reports
  `ok: false` instead of claiming `kernel`.
- `npm run test:real`: the opt-in fact check on a provisioned machine. It asserts that a
  consumer's env reaches the child, that `dispose()` leaves no `srt-win.exe` behind, and
  that a `denyRead` path is refused inside the wrapped command.

### Tests

- `tests/srt.test.mjs`: probe with and without an srt-win path, the env var winning over
  the packaged constant, a dependency error, and `loopbackMismatch`.
- `tests/srt-wrap.test.mjs`: `denyRead`/`denyWrite`/`deniedDomains` reach the ASRT config;
  `wrapWithSandboxArgv` is awaited; an empty argv fails closed.
- `tests/policy.test.mjs`: CVE-2026-54090 (separator in the command refused, separator in a
  quoted argument allowed); the env model (PATH/HOME survive, `denyEnv` strips, overrides
  win).
- `tests/seam.test.mjs`: `wrapSpawn` at level `kernel` either throws or returns a command
  different from the input — the test that would have caught the "kernel level lies" defect.

### Removed files (no git history; described here so the decision is checkable)

The working tree had no `.git` directory, so `git log`/`git status` could not confirm
whether these were a previous session's work. They were:

- `tests/harness.mjs` — an 11-scenario headless harness that imported `normalizePolicy`
  and `readSandboxConfig` from `compat.ts` and asserted error strings
  (`"Refusing to run unsandboxed"`) that the code did not produce. Its scenarios are now
  covered by the split files (`none`, `policy`, `registry`, `seam`, `load-policy`, `srt`,
  `srt-wrap`), each of which asserts behaviour the code actually has.
- `src/backends/index.ts` — a `createProvider(level)` that returned a **fresh** provider
  per call, bypassing the process-wide registry. That defeats the one-provider-per-process
  rule (ASRT binds a proxy on one of ten ports). Its job is done by `resolveProvider` in
  `seam.ts`, which registers the provider in the registry before returning it.

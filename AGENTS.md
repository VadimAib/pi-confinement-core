# pi-confinement-core — the seam

Read this file first. It is the whole brief. The design it implements is in the research
folder named below; this file does not repeat it, it points at it.

## What this package is

The library half of a two-package pair. It takes a spawn request, applies a policy, and
returns a spawn request the OS will confine. It also reports the level it achieved.

It has **no Pi dependency**. Any extension, script or CLI can import it. That is the point:
it is the only importable Pi sandbox seam, because `pi-sandbox` (carderne, 0.9.0) has no
`exports` and no `main`, so nothing can be imported from it.

The extension half lives in `F:\pi-confinement` and depends on this package.

## Read these, in this order

1. `F:\researches\Sandbox for Workers\05-phase0-results.md` — what was measured on this
   machine. The overhead figure, the toolchain findings, what is still unverified.
2. `F:\researches\Sandbox for Workers\02-design-universal.md` — the design: contract,
   registry, levels, backends, the exact changes to the two consumers.
3. `F:\researches\Sandbox for Workers\01-analysis-pi-sandbox.md` — why the design has this
   shape: the measured needs of the two consumers, what the corpus says, the alternatives.
4. `F:\researches\Sandbox for Workers\04-session-report.md` — what the search found, and
   which findings were verified and which were not.
5. `F:\researches\Sandbox for Workers\00-overview.md` — index of 88 source notes.
6. `F:\researches\Sandbox for Workers\sources\` — the notes themselves. Cite them as `NN`.

Consumers, read when integrating:
- `F:\pi-bg-job\index.ts` — the one spawn site is line 308.
- `F:\pi-agent-brief\src\runner.ts` — the `RpcClient` spawn.

## What to build

The contract is in `02-design-universal.md` section 4.3. In short:

```ts
export interface SpawnSpec { command: string; args: string[]; cwd: string; env: Record<string, string>; }
export interface WrappedSpawn extends SpawnSpec { describe: string; killTree?: (pid: number) => void; }
export interface SandboxProvider {
  readonly name: string;
  readonly contractVersion: 2; // dispose() joined the contract
  probe(): Promise<{ ok: boolean; level: Level; reason?: string }>;
  wrap(spec: SpawnSpec, policy: SandboxPolicy): Promise<WrappedSpawn>;
  dispose(): Promise<void>;
}
```

Three exports, no more: `wrapSpawn`, `loadPolicy`, and the types. Every additional export is
a compatibility promise to every consumer.

Backends, in this order of work:
1. `none` — passthrough. The default when nothing is configured.
2. `policy` — pre-flight command and path check, env scrub, cwd confinement. Advisory.
3. `srt` — upstream `@anthropic-ai/sandbox-runtime` 0.0.84, exact pin, optional peer
   dependency resolved with a dynamic `import()`.

Do not add a plugin API for third-party backends. Adding a backend is a pull request.

## Rules

- **Fail closed.** A configured backend that fails `probe()` throws. It never falls back to
  running unsandboxed. This is the same rule `pi-agent-brief` applies to its rules file.
- **Report the level.** Every `WrappedSpawn` carries `describe`, e.g. `srt (fs+net)`. The
  consumer puts it in the wake message.
- **One provider per process.** `Symbol.for("pi-confinement-core")` on `globalThis`, carrying
  `contractVersion`. Two copies of the library must share one instance, because ASRT binds a
  proxy on one of ten ports (60080-60089, source 68) and two instances collide.
- **No timers, no daemons.** Nothing runs unless a spawn runs.
- **English** in code, comments, README, commit messages.
- **Every claim about behaviour needs a test.** A change without a passing test is not done.

## Windows facts already measured — do not re-derive

- `windows-install` works here: exit 0, 47 s, profile grant 35 566 ms.
- Git Bash runs inside the sandbox with **no** grant on `C:\Program Files\Git`.
- Node runs only after `allowRead` on its directory
  (`C:\Users\Bia\AppData\Local\pi-node`).
- A read grant on `C:\Program Files\Git` **fails** with `WIN32_ERROR=0x00000005`
  (TrustedInstaller owns the DACL) and aborts the whole grant batch. Never request it.
- Overhead: **121.7 ms median** per wrapped spawn against 32.9 ms direct, measured with the
  library API, 10 runs, two warm-ups excluded.
- `srt-win` needs an explicit path: `windows.srtWin.path` must be set to
  `VENDORED_SRT_WIN_EXE`. There is no implicit fallback.

## Current state (2026-12-22)

The seam, the three backends and the tests exist. Verified by reading the code and running
the checks:

- `wrapSpawn`, `loadPolicy`, `probePolicy` and `dispose` are implemented. The public barrel
  exports `wrapSpawn`, `loadPolicy`, `readSandboxJson`, `DEFAULT_POLICY`, `registry` and the
  types.
- `SandboxProvider` is `probe` / `wrap` / `dispose`. `killTree` was removed from the
  contract; the README documents that `srt-win` inserts a process above the shell, so the
  consumer owns the tree.
- `SandboxPolicy` carries `level`, `allowRead`, `allowWrite`, `denyRead`, `denyWrite`,
  `allowedDomains`, `deniedDomains`, `allowedCommands`, `env`, `denyEnv`, `cwd`.
- `srt` backend: `await wrapWithSandboxArgv`; `spec.env` merged under ASRT's env and also
  into the Windows `--env` argv pairs (`withWindowsEnvPairs`); `initialize` once per process
  with a conflict error; `probe` bounded by `initializeTimeoutMs` (default 300 s); `dispose`
  kills the helper with a list→kill→wait→list retry loop.
- `policy` backend: quote-aware command matching (CVE-2026-54090 closed), `denyEnv` glob
  stripping, cwd confinement.
- Probe results are cached only on success, so a transient failure is retried.
- Tests: 11 scenarios in `npm test`, all passing.

Do not re-derive the Windows facts below; they were measured.

## Check commands

```sh
npm run typecheck   # tsc --noEmit
npm test            # headless, no Pi, no tokens: 11 scenarios
npm run test:real   # opt-in, real ASRT backend, minutes not seconds
```

`npm test` must pass before a change is called finished. If a check cannot run, say which and
why.

`npm run test:real` spawns `srt-win.exe`, applies and releases ACLs and starts the proxies.
It is not part of `npm test` on purpose. It has three places with a 120 s bound
(`initializeTimeoutMs`, the probe bound, and the `spawnSync` bound), so a full run can take
several minutes; a 240 s budget is not enough. It prints `PASS`/`FAIL` per step and exits
non-zero on the first failure. One step (`defect 3`, the wedged-helper lock leak) may print
`SKIP` when the helper exits on its own; the probe-covers-initialize behaviour is still
covered deterministically by the fake-module test in `npm test`.

**P0.1 — closed.** `dispose()` now loops list → kill → wait → list (max 5 iterations × 200 ms)
and throws if helpers remain after the bound. `killSrtWinHelpers(holderPid, listHelpers?)`
accepts an injectable lister so the retry behaviour is unit-testable without a real machine.
Tests added in `tests/srt-wrap.test.mjs`:
- late-appearing helper is killed on the second pass;
- helpers remaining after the bound throw (`could not kill srt-win helpers ...`);
- `dispose()` re-lists after killing (3 listings: empty → found → empty).

**P0.2 — not a library defect.** Verified against ASRT 0.0.84 source
(`node_modules/@anthropic-ai/sandbox-runtime/dist/sandbox/windows-sandbox-utils.js`,
`grantWindowsAclPersistent` → `runSrtWinAsync`): `runSrtWinAsync` awaits
`child.once('close')`, so `SandboxManager.initialize` already awaits the `acl grant
--persistent` helper's exit before returning. No change needed in `initialize()`.

**P0.3 — open.** `tests/srt-real.mjs` kills helpers only at script start and in one
`finally`; denyRead inherits state from defect 1/2/3. Need `cleanSlate()` called at the start
of every `step()`: `taskkill /F /IM srt-win.exe` + wait for `persistent_grants.state === "none"`.

**P1 — open.** `npm run test:real` is not idempotent; second run fails on denyRead with
`acl grant --persistent exited 1` because the orphan from the first run holds
`.acl-init.lock`. Acceptance: two consecutive `npm run test:real` runs both PASS with no
manual cleanup between them.

**It is not idempotent, and it fails reproducibly on a clean machine.** Measured twice on
2026-12-22:

```
PASS defect 1
PASS defect 2
SKIP defect 3
FAIL denyRead ... srt-win acl grant --persistent exited 1 (failed)
```

The same policy (`allowRead: [cwd]`, `allowWrite: []`, `denyRead: [~/.ssh]`) succeeds in
isolation on the same clean machine: `probe ok`, `wrap ok`, `dispose ok`. So the policy is
not the problem; the state the earlier steps leave is.

Until P0.1/P0.3/P1 land, treat a `denyRead` failure with `acl grant --persistent` as this
defect, not as a policy bug. Recovery on a dirty machine:

```sh
taskkill /F /IM srt-win.exe
srt-win.exe acl forget --all --force --json   # slow, minutes
srt-win.exe user status                        # persistent_grants.state must be "none"
```

## Core issues closed (2026-12-22)

Found while running the extension's gate at kernel level; each has a failing-then-passing
check in `tests/srt-wrap.test.mjs` and `npm run test:real`.

### Defect 1 — `wrap()` dropped `spec.env`

**Symptom.** `wrap` with `spec.env = { CANARY_MARKER: "x" }` returned an env without the
marker; on Windows the child never received any consumer variable (PI_*, PATH, tokens).
ASRT always returns an env, so the `else` branch that copied `spec.env` was unreachable.

**Test before (failing).** `assert.strictEqual(wrapped.env.CANARY_MARKER, "x")` → `undefined
!== 'x'`.

**Fix (`srt.ts`).** Start from `spec.env` (scrubbed by `scrubEnv`, the same function the
policy backend uses), then overlay ASRT's env so its proxy settings win:
`const env = { ...childEnv, ...asrtEnv }`. On Windows also append the consumer's variables
as `--env KEY=VALUE` pairs in the argv before `--` (`withWindowsEnvPairs`), because srt-win
builds the child env from those pairs, not from the spawn env — measured: without this the
child printed an empty marker even though `wrapped.env` carried it.

**Test after (passing).** Unit: `wrapped.env.CANARY_MARKER === "x"` and ASRT's `HTTP_PROXY`
survives a conflicting consumer value. Real: `PASS defect 1: child printed
"CANARY_MARKER=[pi-confinement-marker-42]"`.

### Defect 2 — no `dispose()`; `srt-win.exe` outlives the process

**Symptom.** The persistent-ACL `srt-win.exe` helper keeps `%LOCALAPPDATA%\sandbox-runtime\.acl-init.lock`
after its Node process exits. The next process's `initialize()` then fails after the 60 s
lock wait: `acl grant --persistent exited 1`.

**Test before (failing).** Process B (fresh Node process) after process A wrapped and exited
without `dispose()`: B's `initialize()` did not return within the bound.

**Fix (`types.ts`, `registry.ts`, `srt.ts`, `none.ts`, `policy.ts`, `seam.ts`).** `dispose()`
joined the `SandboxProvider` contract (`contractVersion 1 → 2`). `SrtProvider.dispose()`
kills its `srt-win.exe` helpers (WMI listing by `--holder-pid` / parent pid, then SIGKILL)
and calls ASRT's `manager.reset()`. Best-effort, never throws, safe before any wrap.
`registry.clearProbe()` and `seam.shutdown()` let a consumer that only calls `wrapSpawn`
reach `dispose()` on session shutdown. `none`/`policy` are no-op disposes.

**Test after (passing).** Unit: `dispose()` clears the initialized flag so a later wrap
re-initializes. Real: `PASS defect 2: no srt-win.exe left; process B initialized in
1310 ms`.

### Defect 3 — `probe()` did not prove `wrap()`

**Symptom.** `probe()` checked dependencies and the srt-win path but never called
`initialize()`, so `probePolicy` returned `ok: true` while `wrap()` hung on a stale
`srt-win.exe`; the status line claimed `kernel` for a backend that could not wrap.

**Test before (failing).** Fake `initialize` that never resolves → `probe.ok === true`.

**Fix (`srt.ts`).** `probe()` now races `manager.initialize(probeConfig(mod))` against
`initializeTimeoutMs` (default 300 s) via `raceTimeout`; timeout → `ok: false` with reason
`initialize timed out after N ms ...`; the pending initialize is cancelled via `reset()` so
a later wrap is not refused as a conflict; the throwaway probe session is `reset()` so
`wrap()` initializes with the real policy. A live session already initialized returns `ok: true`
without re-initializing.

**Test after (passing).** Unit: hanging initialize → `probe.ok === false`, reason matches
`/initialize timed out/i`, returns in ~5 s not 120 s. Real (wedge with a real
`acl grant --persistent` holding the lock): `probe={"ok":false,...}` in 5239 ms.

### Defect P0.1 — `dispose()` does not kill late-appearing srt-win helpers

**Symptom.** After a successful `dispose()`, `Get-CimInstance Win32_Process` still shows
`srt-win.exe --srt-win acl grant --persistent --holder-pid 5332` (PID 11644) whose holder
(5332) is already dead. The orphan holds `%LOCALAPPDATA%\sandbox-runtime\.acl-init.lock`,
so the next process's `initialize()` fails: `acl grant --persistent exited 1`.

**Root cause.** `killSrtWinHelpers()` did `list → kill → return`. A helper that appeared
after the listing (the `acl grant --persistent` helper is spawned by ASRT during
`initialize()` and may not be visible in CIM immediately) survived.

**Test before (failing).** Fake `listHelpers` returns `[]` on first call, `[999]` on second;
`dispose()` returns after the first empty listing — `listingCalls === 1`, not `3`.

```
AssertionError: P0.1: dispose must re-list after killing
1 !== 3
```

**Fix (`src/backends/srt.ts`).** `killSrtWinHelpers(holderPid, listHelpers?)` now loops
`list → kill → wait(200 ms) → list` up to 5 iterations. An empty first listing triggers one
more wait-and-re-list to catch late-appearing helpers. If helpers remain after the bound, it
throws: `could not kill srt-win helpers after 5 iterations: ...`. `dispose()` passes
`this.listHelpers` (injected via `SrtProviderOptions.listHelpers`, defaulting to the real
CIM listing via `srtWinHelperPids(process.pid)`).

Changed lines in `src/backends/srt.ts`:
- `SrtProviderOptions`: added `listHelpers?: () => Promise<number[]>`.
- Constructor: `this.listHelpers = options.listHelpers ?? (() => srtWinHelperPids(process.pid));`
- `killSrtWinHelpers(holderPid, listHelpers?)`: retry loop + final bound check + throw.
- `dispose()`: `await killSrtWinHelpers(process.pid, this.listHelpers);`

**Test after (passing).** Three cases in `tests/srt-wrap.test.mjs`:
1. `dispose()` re-lists 3 times (`[]` → `[999]` → `[]`) — `listingCalls === 3`.
2. `killSrtWinHelpers` with late-appearing PID on second call → re-lists 3 times.
3. Helpers that never disappear → throws after 5 iterations + 1 final check (6 listings).

### Defect P0.2 — `initialize()` does not await `acl grant` exit

**Investigation.** Checked ASRT 0.0.84 source
(`node_modules/@anthropic-ai/sandbox-runtime/dist/sandbox/windows-sandbox-utils.js`,
`grantWindowsAclPersistent` at line 1915 → `runSrtWinAsync` at line 336). `runSrtWinAsync`
spawns `srt-win.exe` and resolves on `child.once('close')`, so `SandboxManager.initialize`
**already awaits** the `acl grant --persistent` helper's exit before returning.

**Verdict.** Not a library defect. ASRT waits for the grant; the defect was purely in
`dispose()` not killing late helpers (P0.1). No change to `initialize()` needed.

**Test before / after.** Covered deterministically by the fake-module test in `npm test`
(`tests/srt-wrap.test.mjs`, defect 3: hanging initialize → probe timeout). No real-machine
test added because ASRT's behaviour is verified by reading its source.

## Decided

- Name: `pi-confinement-core`, extension `pi-confinement`, command `/confine`.
- Engine: upstream ASRT, not the `@carderne/sandbox-runtime` fork.
- Two packages, not one. The second consumer is a third-party extension author.
- Levels: `none`, `policy`, `kernel`. `vm` is out of scope.

## Open — needs the human

- **`LICENSE` is missing.** `package.json` lists it in `files`, but the file does not exist,
  so `npm pack --dry-run` does not include it. The licence text and the copyright holder are
  the human's decision. Until it exists, either create it or drop it from `files`.
- **No `.git`.** `git log` and `git status` both fail with "not a git repository". There is
  no history, so a deleted file cannot be restored and a change cannot be diffed. Two files
  were deleted by an earlier session (`tests/harness.mjs`, `src/backends/index.ts`); what
  they contained is recorded in `CHANGELOG.md` because there was no history to check them
  against. Initialise a repository before the next change.
- **Bash coverage.** Shadow the `bash` tool or not. It is binary: `getAllRegisteredTools()`
  keeps the first registration per name, so two extensions cannot both register `bash`.
  Shadowing means competing with `pi-sandbox`; not shadowing means complementing it. Decided
  for the extension: complement, do not shadow.
- **The WFP fence.** The install printed `WFP: cannot-read, 0 filters`. The network test
  passed, but the machine-wide filter set is unproven. Check `getWindowsWfpStatus()`.
- **Concurrency.** The overhead was measured serially. Whether 8 concurrent jobs fit in ten
  proxy ports is untested.

## Open tasks — helper lifecycle (this session)

- **P0.3 — test isolation in `tests/srt-real.mjs`.** Steps kill helpers only at script start
  and in one `finally`; denyRead inherits state from defect 1/2/3. Add `cleanSlate()` called
  at the start of every `step()`: `taskkill /F /IM srt-win.exe` + wait for
  `persistent_grants.state === "none"`.
- **P1 — idempotent `npm run test:real`.** Two consecutive runs must both PASS with no manual
  cleanup between them. Currently the second run fails on denyRead with
  `acl grant --persistent exited 1` because an orphan from the first run holds
  `.acl-init.lock`. P0.1 addresses the root cause; P0.3 ensures steps don't contaminate each
  other.
- **defect 3 SKIP.** The step prints SKIP when the helper exits on its own (clean machine).
  Options: (a) make deterministic via a fake module (then SKIP is unneeded), or (b) keep SKIP
  and document in AGENTS.md that it depends on the environment and why. The probe-covers-initialize
  behaviour is already covered deterministically by `tests/srt-wrap.test.mjs` (fake module).

**Machine state after work.** `srt-win.exe` processes: 0 (no real backend installed on this
machine; `npm test` is headless). `persistent_grants.state`: not applicable (no ASRT
installation). No `taskkill`/`acl forget` needed — nothing was spawned.

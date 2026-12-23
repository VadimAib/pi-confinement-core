# pi-confinement-core

Sandbox seam for Pi extensions: wrap a spawn request, apply a policy, return a confined
spawn spec. **No Pi dependency.** Any extension, script or CLI can import it.

This is the library half of a two-package pair. The extension half (`pi-confinement`)
depends on it and adds the status line, `/confine`, and the `tool_call` guard.

## Install

### From npm

```sh
npm i pi-confinement-core
```

### From GitHub

```sh
npm i https://github.com/VadimAib/pi-confinement-core.git
# or
npm i github:VadimAib/pi-confinement-core
```

The GitHub install tracks `master` — there are **no tags and no releases** on GitHub.
Versions are published to npm only; the GitHub copy is the source, not a release.

The sandbox engine (`@anthropic-ai/sandbox-runtime@0.0.84`) is an **optional peer
dependency**. Install it only when you want the kernel level:

```sh
npm i @anthropic-ai/sandbox-runtime@0.0.84
```

Without it, levels `none` and `policy` still work; `kernel` fails closed (probe throws).

## Versioning

`pi-confinement-core` follows semantic versioning. The `1.0.0` release freezes the public
API: `wrapSpawn`, `loadPolicy`, `probePolicy`, `shutdown`, and all types (`Level`,
`SpawnSpec`, `WrappedSpawn`, `SandboxProvider`, `SandboxPolicy`) will not change without a
new major release. The `SandboxProvider` contract (`probe` / `wrap` / `dispose`,
`contractVersion 2`) is likewise frozen.

Consumers on `^0.1.0` should bump to `^1.0.0` to adopt. No code change is required — every
export used by `pi-confinement` and `pi-agent-brief` is present and behaves the same.

The optional peer dependency `@anthropic-ai/sandbox-runtime` is pinned exactly to
`0.0.84` (`peerDependenciesMeta` marks it optional). Do not drift to `latest` or a range:
ASRT is a Beta Research Preview with documented breaking changes, and the seam isolates
that churn to the `srt` backend only.

## Publishing

Versions are published to npm only; there are no tags or releases on GitHub. The
pre-commit guard (`precommit.mjs`) aborts a commit unless the local version is newer than
the latest published version of `pi-confinement-core`.

### SLSA provenance

Publish from GitHub Actions with `id-token: write` (OIDC) and run `npm publish
--provenance` (npm 10.x, this machine runs 10.9.9): npm signs the build and attaches
SLSA provenance to the published package version. The workflow below publishes on a
manual `release` dispatch (or on a version tag) and is the provenance step of a 1.0.0
release:

```yaml
name: release
on:
  workflow_dispatch:
  push:
    tags: ["v*"]
jobs:
  publish:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write   # OIDC trust with npm for provenance signing
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          registry-url: https://registry.npmjs.org
      - run: npm ci
      - run: npm run typecheck && npm test
      - run: npm publish --provenance --access public
        env:
          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
```

`npm publish --provenance` emits SLSA Build L1 provenance; it appears on the package
page on npm and consumers can verify the published package against it. A local publish
without the Actions OIDC context produces no provenance — that is fine for pre-1.0
iterations, but a stable release must carry it.

## Module resolution

`main` and `exports` point at `src/index.ts` (TypeScript source, no build step). Consumers
run under Pi, which strips types before executing. If you import this package from plain
Node, run with `--experimental-strip-types` or bundle the TypeScript first.

## API

```ts
import { wrapSpawn, loadPolicy, probePolicy, shutdown, type SandboxPolicy } from "pi-confinement-core";

const policy = await loadPolicy(process.cwd());  // reads <cwd>/.pi/sandbox.json or ~/.pi/agent/sandbox.json
const probe = await probePolicy(policy);        // { ok, level, reason? } — no spawn
const spec = await wrapSpawn({ command, args, cwd, env }, policy);
spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env });
// spec.describe -> "none" | "policy" | "srt (fs+net)" (for wake message / status line)
await shutdown();                               // release the kernel session on exit
```

### `wrapSpawn(spec, policy?)`

Resolves the backend for `policy.level`, probes it, and wraps the spawn spec.
**Fail-closed:** a backend that fails `probe()` throws; never falls back to running
unsandboxed.

Returns `WrappedSpawn` (`SpawnSpec` + `describe`). The `killTree` field was removed from
the contract — kill-tree handling is the consumer's responsibility (pi-bg-job uses its own
pid-file trick). See "The wrapper process" below for what the kernel level actually spawns.

### `loadPolicy(cwd?)`

Reads `sandbox.json` from a **directory**: `<cwd>/.pi/sandbox.json` first, then
`~/.pi/agent/sandbox.json` as the fallback. With no argument, `process.cwd()` is used.
The project-local file wins; the two are not merged.

Missing file at both locations → default `none` policy. A file that exists but is
unreadable or malformed → throws (fail-closed). The argument is a directory, not a file
path: `loadPolicy(ctx.cwd)` is the intended call.

### `probePolicy(policy)`

Probes the backend for a policy without wrapping a command. Returns
`{ ok, level, reason? }`. Use it for a status line or a canary that must not pay for a
spawn. Fail-closed: a backend that cannot prove it enforces reports `ok: false`.

At kernel level the probe **initializes the session** and then resets it: dependencies and
a binary path are not proof that `initialize()` completes, and a stale `srt-win.exe` makes
it fail after a 60 s lock wait. A probe that skipped it reported `kernel` for a backend
that could not wrap (measured). The cost is one throwaway initialize per process; the
result is cached in the registry, so it is paid once.

### `shutdown()`

Disposes every registered provider and drops the cached probe results. Call it on session
shutdown. The kernel backend leaves `srt-win.exe` holding
`%LOCALAPPDATA%\sandbox-runtime\.acl-init.lock` after the Node process is gone, and the next
process's `initialize()` then fails after a 60 s wait (measured). Best-effort: one provider
that fails to release does not stop the others.

### Levels

| Level | Mechanism | Boundary |
|-------|-----------|----------|
| `none` | passthrough | none |
| `policy` | pre-flight command/path check, env scrub, cwd confinement | advisory |
| `kernel` | ASRT (Seatbelt / bubblewrap / Windows restricted token + WFP) | real |

### Policy fields

| Field | Meaning |
|-------|---------|
| `level` | `"none"` \| `"policy"` \| `"kernel"` |
| `allowRead` | paths the child may read (prefix or glob) |
| `allowWrite` | paths the child may write (prefix or glob) |
| `denyRead` | paths the child may never read (takes precedence over `allowRead`) |
| `denyWrite` | paths the child may never write (takes precedence over `allowWrite`) |
| `deniedDomains` | domains the child may never contact (takes precedence over `allowedDomains`) |
| `allowedDomains` | domains the child may contact (empty = deny all network) |
| `allowedCommands` | commands the child may run (policy-level pre-flight check) |
| `env` | environment variable overrides forced into the child |
| `denyEnv` | environment variable name patterns to strip (secrets, tokens, keys) |
| `cwd` | confine the child's working directory to this directory |

## The wrapper process (kernel level, Windows)

`srt-win` does **not** exec the shell. `wrapSpawn` returns
`command = srt-win.exe`, `args = ["--srt-win", "exec", ..., "--", "cmd.exe", "/d", "/s",
"/c", "<the original command line>"]`. The process tree is:

```
your process -> srt-win.exe -> cmd.exe -> bash.exe -> ...
```

So `child.pid` from `spawn(spec.command, spec.args, ...)` is the **wrapper**, not the
shell. A tree-kill on that pid (`taskkill /F /T /PID <child.pid>`) reaches the shell and
everything below it. A kill aimed at the shell's own pid (pi-bg-job's pid-file trick) still
reaches the shell's descendants but leaves `srt-win.exe` and `cmd.exe` alive — kill the
spawned pid instead. This is why `killTree` is not in the contract: the consumer already
holds the wrapper's pid.

### The child's environment on Windows

`srt-win` builds the child's environment from the `--env KEY=VALUE` pairs in its own argv,
**not** from the environment it is spawned with: "The command inherits nothing else of this
process's environment" (ASRT 0.0.84). So `wrapped.env` alone is not enough — a variable that
is only in the spawn env never reaches the child. `wrapSpawn` therefore also appends the
consumer's variables as `--env` pairs before the `--` separator, skipping any name ASRT
already sets (its proxy settings are the network boundary and must win). Measured before
that: `wrapped.env` carried `CANARY_MARKER`, the child printed an empty value; after it, the
child printed the marker. On macOS and Linux the child inherits the spawn env, so the argv
is returned unchanged.

`denyEnv` and `policy.env` are applied at kernel level too, through the same `scrubEnv` the
`policy` backend uses, so the two levels cannot disagree about what the child sees.

## Registry

One provider per process. `Symbol.for("pi-confinement-core")` on `globalThis` carries
`contractVersion`. Two copies of the library share one instance, because ASRT binds a proxy
on one of ten ports (60080-60089) and two instances collide.

## Commands

```sh
npm run typecheck   # tsc --noEmit
npm test            # headless, no Pi, no tokens, no srt-win.exe
npm run test:real   # opt-in: spawns srt-win.exe, applies ACLs, starts the proxies
```

`npm test` drives the srt backend with a fake ASRT module, so it never touches the
machine's install state. `npm run test:real` is the fact check on a provisioned machine:
it asserts that a consumer's env reaches the child, that `dispose()` leaves no
`srt-win.exe` behind, and that a `denyRead` path is refused inside the wrapped command.

### Pre-commit guard

`npm run precommit` (`precommit.mjs`) runs before every commit: it compares the
version in `package.json` against the latest published version of `pi-confinement-core` on
npm and aborts the commit when the local version is not newer. Install the hook once:

```sh
# .git/hooks/pre-commit (not tracked — copy manually after a fresh clone)
printf '#!/bin/sh\nnode --experimental-strip-types precommit.mjs\n' > .git/hooks/pre-commit
chmod +x .git/hooks/pre-commit
```

The hook is a safety net for the rule: commit only to a version newer than what is on npm.
No tags or releases are made on GitHub — versions are published to npm only.

## Windows

Git Bash and Node run confined under srt-win. Native `curl.exe`, WinINet, `git` with
`http.sslBackend=schannel`, and `cargo` cannot complete a TLS handshake under a restricted
token (Schannel gap). `windows-install` must be run once (elevated) before the kernel level
works. Set `VENDORED_SRT_WIN_EXE` to the path of the vendored `srt-win.exe` binary.

### Measured on this machine (2026-12-22)

- **The boundary works.** Inside a wrapped command, `cat C:\Users\<you>\.ssh\<file>` returns
  `Permission denied`; the same read outside the sandbox succeeds. Reproduced by
  `npm run test:real` (`PASS denyRead`).
- **The first probe after an install is slow.** `initialize()` runs the WFP egress verify
  (16 probes, each waiting out a blocked connect): measured **182 765 ms** once. A later
  probe on the same machine measured **646 ms**. The default probe timeout is 300 s to
  clear the one-time path.
- **A stale `srt-win.exe` holds the session lock.** `%LOCALAPPDATA%\sandbox-runtime\.acl-init.lock`
  is held by a helper that outlives a crashed consumer; the next `initialize()` then waits
  out the lock. `dispose()` releases it; `probe()` reports a timeout instead of claiming
  `kernel`.

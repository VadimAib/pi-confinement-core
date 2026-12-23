// tests/srt-real-leak.mjs — process A for the probe() fact check.
// Wraps a command and then STAYS ALIVE, which is what keeps srt-win.exe holding
// .acl-init.lock. A second process probing while A is alive must time out rather than
// report `kernel`. Spawned by tests/srt-real.mjs.
//
// It exits on SIGTERM (or after HOLD_MS) without dispose(), so the helper is left behind
// exactly as a crashed consumer would leave it.
import { SrtProvider } from "../src/backends/srt.ts";

const CWD = process.cwd();
const HOLD_MS = Number(process.env.LEAK_HOLD_MS ?? "30000");

const provider = new SrtProvider();
const probe = await provider.probe();
if (!probe.ok) {
  console.error(`leak: probe failed: ${probe.reason}`);
  process.exit(1);
}
await provider.wrap(
  {
    command: process.execPath,
    args: ["-e", "1"],
    cwd: CWD,
    env: {},
  },
  {
    level: "kernel",
    allowRead: [CWD],
    allowWrite: [],
    denyRead: [],
    denyWrite: [],
    deniedDomains: [],
    allowedDomains: [],
    allowedCommands: [],
    env: {},
    denyEnv: [],
    cwd: CWD,
  },
);
console.log(`leak: pid=${process.pid} wrapped, holding the session lock for ${HOLD_MS} ms`);

// Stay alive so the helper keeps the lock. No dispose(): that is the point.
setTimeout(() => process.exit(0), HOLD_MS);

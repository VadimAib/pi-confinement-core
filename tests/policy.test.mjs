import assert from "node:assert/strict";
import { PolicyProvider } from "../src/backends/policy.ts";

const provider = new PolicyProvider();

assert.strictEqual(provider.name, "policy");
assert.strictEqual(provider.contractVersion, 2);

const probe = await provider.probe();
assert.strictEqual(probe.ok, true);
assert.strictEqual(probe.level, "policy");

// ---- happy path: allowed command, cwd under policy, env scrub ----
const wrapped = await provider.wrap(
  { command: "node", args: ["script.js"], cwd: "/proj/sub", env: { PI_TOKEN: "abc", NODE_ENV: "dev" } },
  {
    level: "policy",
    allowRead: ["/proj"],
    allowWrite: ["/proj/out"],
    allowedDomains: [],
    allowedCommands: ["node"],
    env: { PI_TOKEN: "abc" },
    cwd: "/proj",
  },
);
assert.strictEqual(wrapped.command, "node");
assert.deepStrictEqual(wrapped.args, ["script.js"]);
assert.strictEqual(wrapped.cwd, "/proj/sub");
// env scrub: NODE_ENV passes through (not in denyEnv), PI_TOKEN is forced by override
assert.deepStrictEqual(wrapped.env, { PI_TOKEN: "abc", NODE_ENV: "dev" });
assert.strictEqual(wrapped.describe, "policy");

// ---- command not allowed ----
await assert.rejects(
  provider.wrap(
    { command: "curl", args: ["example.com"], cwd: "/proj", env: {} },
    { level: "policy", allowRead: [], allowWrite: [], allowedDomains: [], allowedCommands: ["node"], env: {}, cwd: "/proj" },
  ),
  /command not allowed by policy/,
);

// ---- cwd outside policy cwd ----
await assert.rejects(
  provider.wrap(
    { command: "node", args: [], cwd: "/etc", env: {} },
    { level: "policy", allowRead: [], allowWrite: [], allowedDomains: [], allowedCommands: ["node"], env: {}, cwd: "/proj" },
  ),
  /cwd outside policy cwd/,
);

// ---- default deny: no allowedCommands means all commands allowed ----
const open = await provider.wrap(
  { command: "anything", args: [], cwd: "/proj", env: {} },
  { level: "policy", allowRead: [], allowWrite: [], allowedDomains: [], allowedCommands: [], env: {}, cwd: "/proj" },
);
assert.strictEqual(open.command, "anything");

// ---- cwd nested under policy cwd is allowed ----
const nested = await provider.wrap(
  { command: "node", args: [], cwd: "/proj/deep/nested", env: {} },
  { level: "policy", allowRead: [], allowWrite: [], allowedDomains: [], allowedCommands: ["node"], env: {}, cwd: "/proj" },
);
assert.strictEqual(nested.command, "node");

console.log("ok - policy backend checks");

// ---------------------------------------------------------------------------
// Review item 5: CVE-2026-54090. A first-token allowlist (`git *`) must not let a
// shell separator through. The command line is checked quote-aware: a separator in the
// command is refused, a separator inside a quoted argument is a literal token.
// ---------------------------------------------------------------------------
const cvePolicy = {
  level: "policy",
  allowRead: [],
  allowWrite: [],
  denyRead: [],
  denyWrite: [],
  deniedDomains: [],
  allowedDomains: [],
  allowedCommands: ["git *"],
  env: {},
  denyEnv: [],
  cwd: "/proj",
};

// A plain allowed command passes.
{
  const w = await provider.wrap(
    { command: "git", args: ["status"], cwd: "/proj", env: {} },
    cvePolicy,
  );
  assert.strictEqual(w.command, "git");
}

// The review example: a separator in the command string is refused, even though the
// pattern `git *` would prefix-match it.
for (const command of [
  "git status; rm -rf /",
  "git status && rm -rf /",
  "git status | sh",
  "git status `id`",
  "git status $(id)",
]) {
  await assert.rejects(
    provider.wrap({ command, args: [], cwd: "/proj", env: {} }, cvePolicy),
    /command not allowed by policy/,
    `CVE-2026-54090: ${JSON.stringify(command)} must be refused`,
  );
}

// A separator INSIDE a quoted argument is a literal token, not a new command: allowed.
{
  const w = await provider.wrap(
    { command: "git", args: ["commit", "-m", "fix; typo"], cwd: "/proj", env: {} },
    cvePolicy,
  );
  assert.strictEqual(w.command, "git");
}

// ---------------------------------------------------------------------------
// Review item 4: the env model. `denyEnv` strips secrets; `env` overrides win; the
// rest of the environment passes through (PATH, HOME survive).
// ---------------------------------------------------------------------------
{
  const w = await provider.wrap(
    {
      command: "node",
      args: [],
      cwd: "/proj",
      env: {
        PATH: "/usr/bin",
        HOME: "/home/u",
        GITHUB_TOKEN: "ghp_secret",
        AWS_SECRET_ACCESS_KEY: "aws_secret",
        NODE_ENV: "dev",
      },
    },
    {
      level: "policy",
      allowRead: [],
      allowWrite: [],
      denyRead: [],
      denyWrite: [],
      deniedDomains: [],
      allowedDomains: [],
      allowedCommands: ["node"],
      env: { NODE_ENV: "production" },
      denyEnv: ["*TOKEN*", "AWS_*"],
      cwd: "/proj",
    },
  );
  assert.strictEqual(w.env.PATH, "/usr/bin", "PATH must survive (a command without it cannot run)");
  assert.strictEqual(w.env.HOME, "/home/u", "HOME must survive");
  assert.strictEqual(w.env.GITHUB_TOKEN, undefined, "denyEnv must strip *TOKEN*");
  assert.strictEqual(w.env.AWS_SECRET_ACCESS_KEY, undefined, "denyEnv must strip AWS_*");
  assert.strictEqual(w.env.NODE_ENV, "production", "env overrides must win");
}

console.log("ok - policy CVE-2026-54090 and env model");

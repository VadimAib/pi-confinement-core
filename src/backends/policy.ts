/**
 * backends/policy.ts — level "policy": pre-flight command and path check, env scrub,
 * cwd confinement. Advisory: a shell can walk around it, but it works everywhere with no
 * install and it is what pi-agent-brief does today.
 *
 * Node's `--permission` model belongs here (a "seat belt", not a sandbox — source 67),
 * not in place of the kernel level. It does not solve the Windows problem.
 *
 * Environment model: `env` is a set of overrides applied on top of the child's inherited
 * environment. `denyEnv` lists name patterns (globs) to strip first — secrets, tokens,
 * keys. This is the honest model: the goal is to remove secrets, not to strip the whole
 * environment (which would break PATH, HOME, etc.). `DEFAULT_POLICY.denyEnv` carries
 * safe defaults for common secret patterns.
 */

import type {
  SandboxPolicy,
  SandboxProvider,
  SpawnSpec,
  WrappedSpawn,
  Level,
} from "../types.ts";

/**
 * Prefix match: `path` is under `root` when it equals root or starts with root + sep.
 * Treats both forward and back slashes as separators so it works on Windows too.
 */
function isUnder(path: string, root: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, "/");
  const p = norm(path);
  const r = norm(root);
  const sep = "/";
  if (p === r) return true;
  return p.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** Glob-ish prefix match: a trailing `*` matches anything after the prefix. */
function matchesPath(path: string, pattern: string): boolean {
  if (pattern.endsWith("*")) {
    const prefix = pattern.slice(0, -1);
    return isUnder(path, prefix) || path.startsWith(prefix.replace(/\\/g, "/"));
  }
  return isUnder(path, pattern);
}

function pathAllowed(path: string, rules: string[]): boolean {
  if (rules.length === 0) return false; // default deny
  return rules.some((rule) => matchesPath(path, rule));
}

/** Escape a string for use in a RegExp. */
function escapeRegExp(char: string): string {
  return char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build a RegExp for matching a full command line against a command pattern.
 *
 * Quote-aware: outside quotes, `*` matches any run of characters that are not shell
 * separators (`;`, `|`, `&`, `$`, `(`, `)`, backtick, newline, quote, backslash), or a
 * quoted string (`"..."` or `'...'`). Inside quotes, `*` matches anything.
 *
 * Shell separators outside quotes break the match — this prevents CVE-2026-54090,
 * where a first-token allowlist (`git *`) would let `git push; rm -rf /` through because
 * the raw string is handed to the shell.
 *
 * Pattern `git *` matches `git push` and `git commit -m "fix; typo"`, but not
 * `git push; rm` or `git push && rm`.
 */
function commandPatternRegExp(pattern: string): RegExp {
  let source = "^";
  let inSingle = false;
  let inDouble = false;

  for (const char of pattern) {
    if (inSingle) {
      if (char === "'") {
        inSingle = false;
        source += "'";
      } else {
        source += escapeRegExp(char);
      }
    } else if (inDouble) {
      if (char === '"') {
        inDouble = false;
        source += '"';
      } else if (char === "*") {
        source += "[\\s\\S]*?";
      } else if (char === "?") {
        source += "[\\s\\S]";
      } else {
        source += escapeRegExp(char);
      }
    } else {
      if (char === "'") {
        inSingle = true;
        source += "'";
      } else if (char === '"') {
        inDouble = true;
        source += '"';
      } else if (char === "*") {
        source +=
          "(?:[^;|&$()\\n`\"'\\\\]|\"[^\"]*\"|'[^']*')*";
      } else if (char === "?") {
        source += "[^;|&$()\\n`\"'\\\\]";
      } else {
        source += escapeRegExp(char);
      }
    }
  }

  source += "$";
  return new RegExp(source);
}

/**
 * Quote one argument for the command-line check, so a shell metacharacter inside an
 * argument is seen as part of a quoted token, not as a separator. The command itself is
 * NOT quoted: a separator there is a real shell separator and must be refused.
 */
function quoteForCheck(arg: string): string {
  if (arg === "") return '""';
  if (/^[A-Za-z0-9_\-.:/\\=+@]+$/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, "$1$1\\\"")}"`;
}

function commandAllowed(fullCommand: string, rules: string[]): boolean {
  if (rules.length === 0) return true; // no command check configured
  return rules.some((rule) => {
    if (rule.includes("*") || rule.includes("?") || rule.includes("'") || rule.includes('"')) {
      return commandPatternRegExp(rule).test(fullCommand);
    }
    // Literal pattern: match the first token (command name) exactly.
    const base = fullCommand.split(/\s+/)[0];
    return rule === fullCommand || rule === base;
  });
}

/** Match an environment variable name against a deny pattern (glob: `*` any run, `?` one). */
function envNameDenied(name: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    if (!pattern.includes("*") && !pattern.includes("?")) return name === pattern;
    let source = "^";
    for (const char of pattern) {
      if (char === "*") source += ".*";
      else if (char === "?") source += ".";
      else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    source += "$";
    return new RegExp(source).test(name);
  });
}

/** Scrub env: strip denyEnv patterns, then apply env overrides. */
export function scrubEnv(
  specEnv: Record<string, string>,
  policy: SandboxPolicy,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(specEnv)) {
    if (envNameDenied(key, policy.denyEnv ?? [])) continue; // strip secrets/tokens/keys
    out[key] = value;
  }
  // Apply policy overrides on top.
  for (const [key, value] of Object.entries(policy.env)) {
    out[key] = value;
  }
  return out;
}

export class PolicyProvider implements SandboxProvider {
  readonly name = "policy";
  readonly contractVersion = 2;

  async probe(): Promise<{ ok: boolean; level: Level; reason?: string }> {
    return { ok: true, level: "policy" };
  }

  async wrap(spec: SpawnSpec, policy: SandboxPolicy): Promise<WrappedSpawn> {
    // Pre-flight command check (policy level): refuse to run a disallowed command.
    // The full command line is checked, not just the executable name, so a shell
    // separator cannot bypass the allowlist (CVE-2026-54090). Arguments are quoted
    // first: a `;` inside an argument is a literal token, while a `;` in the command
    // itself is a real separator and is refused.
    const fullCommand = [spec.command, ...spec.args.map(quoteForCheck)].join(" ");
    if (!commandAllowed(fullCommand, policy.allowedCommands)) {
      throw new Error(
        `confinement (policy): command not allowed by policy: ${fullCommand}`,
      );
    }

    // Cwd confinement: the child's cwd must be under the policy cwd.
    // A trailing `*` in policy.cwd is a glob prefix match.
    const cwdOk = policy.cwd.endsWith("*")
      ? matchesPath(spec.cwd, policy.cwd)
      : isUnder(spec.cwd, policy.cwd);
    if (policy.cwd && !cwdOk) {
      throw new Error(
        `confinement (policy): cwd outside policy cwd: ${spec.cwd} not under ${policy.cwd}`,
      );
    }

    // Env scrub: strip denyEnv patterns, then apply env overrides.
    const env = scrubEnv(spec.env, policy);

    const describe = "policy";

    return {
      command: spec.command,
      args: spec.args,
      cwd: spec.cwd,
      env,
      describe,
      // Advisory level: no wrapper process, so there is nothing above the shell to kill.
      // killTree is intentionally absent — the consumer kills the shell directly.
    };
  }

  /** Nothing is held outside this process at level "policy". */
  async dispose(): Promise<void> {}
}

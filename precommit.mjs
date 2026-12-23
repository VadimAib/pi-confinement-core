// precommit.mjs — pre-commit guard: only commit to an npm version newer than published.
//
// Reads the local version from package.json, asks npm for the latest published version
// of pi-confinement-core, and aborts the commit when local <= published.
//
// Installed as .git/hooks/pre-commit (see README "Pre-commit guard"). Not tracked:
// .dev/ is gitignored and npmignored by design, so the hook must be copied into place
// manually after a fresh clone.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8"));
const local = pkg.version;
const name = pkg.name;

function semverGt(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return true;
    if (pa[i] < pb[i]) return false;
  }
  return false;
}

let published;
try {
  published = execFileSync("npm", ["view", name, "version"], {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
  }).trim();
} catch (err) {
  // npm view fails when the package is unpublished — first publish is always allowed.
  console.log(`precommit: ${name} not published yet; version ${local} is allowed.`);
  process.exit(0);
}

if (!published || semverGt(local, published)) {
  console.log(`precommit: local ${local} > published ${published} — commit allowed.`);
  process.exit(0);
}

console.error(
  `precommit: local version ${local} is not newer than published ${published}; ` +
    `bump version in package.json before committing.`,
);
process.exit(1);

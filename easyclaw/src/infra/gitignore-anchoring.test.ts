// An unanchored directory rule in .gitignore reaches the whole package.
//
// `Core/` sat in the Apple/Swift block of easyclaw/.gitignore, inherited whole
// when the OpenClaw fork was de-submoduled. Unanchored it matched a `core/`
// directory ANYWHERE under easyclaw -- and case-insensitively on any checkout
// with core.ignorecase set, which is every Windows and WSL one. Chunk 15 lost a
// whole new `src/jobs/core/` to it: git ignored the directory, and the commit
// would have landed a plugin-sdk seam pointing at files that were not in the
// tree. Only an explicit-pathspec commit refusing to add them surfaced it.
//
// The rule is `apps/**/Core/` now. This pins both halves of that: the Swift
// trees stay protected, and `src/` is out of reach. `git check-ignore` is the
// authority rather than a string match, because the question is what git does,
// not what the file says.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const repoRoot = path.resolve(packageRoot, "..");

/** True when git ignores the path. Nested paths work without the directory
 *  existing: git infers the directory from the components. */
function isIgnored(relativeToRepo: string): boolean {
  try {
    execFileSync("git", ["check-ignore", "--no-index", "-q", "--", relativeToRepo], {
      cwd: repoRoot,
      stdio: "ignore",
    });
    return true;
  } catch (error) {
    // Exit 1 is "not ignored"; anything else is a broken instrument.
    const status = (error as { status?: number }).status;
    if (status === 1) {
      return false;
    }
    throw error;
  }
}

describe("easyclaw/.gitignore anchors its directory rules", () => {
  it("still protects Core/ inside the vendored Apple app trees", () => {
    expect(isIgnored("easyclaw/apps/shared/OpenClawKit/Sources/Core/x.swift")).toBe(true);
    expect(isIgnored("easyclaw/apps/macos/Core/x.swift")).toBe(true);
  });

  it("leaves a core/ directory in the gateway source alone, in either case", () => {
    for (const candidate of [
      "easyclaw/src/jobs/core/x.ts",
      "easyclaw/src/agents/core/x.ts",
      "easyclaw/src/infra/Core/x.ts",
      "easyclaw/core/x.ts",
    ]) {
      expect(isIgnored(candidate), `${candidate} is ignored`).toBe(false);
    }
  });

  it("carries no unanchored plain-word directory rule that could reach src/", () => {
    // A cheap guard against the same shape coming back under another name. The
    // hazard is specifically a bare `Word/` with no slash before it: it matches
    // at every depth, and a source directory can be called that. Dot-prefixed
    // rules (.build/, .agent/) and the build-output names below are meant to
    // match everywhere and cannot collide with a module directory.
    const lines = readFileSync(path.join(packageRoot, ".gitignore"), "utf8").split(/\r?\n/);
    const deliberate = new Set([
      "node_modules/",
      "dist/",
      "build/",
      "bin/",
      "coverage/",
      "vendor/",
      "tmp/",
      "logs/",
      "DerivedData/",
      "__pycache__/",
      "__openclaw_vitest__/",
    ]);
    const unanchored = lines
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && !line.startsWith("!"))
      .filter((line) => line.endsWith("/") && !line.slice(0, -1).includes("/"))
      .filter((line) => !line.startsWith("."))
      .filter((line) => !deliberate.has(line));

    expect(unanchored).toEqual([]);
  });
});

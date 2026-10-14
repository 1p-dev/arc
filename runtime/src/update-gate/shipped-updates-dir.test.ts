import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { playerOneShippedUpdatesDirCandidates, resolvePlayerOneShippedUpdatesDir } from "./shipped-updates-dir.js";

/**
 * The shipped release notes are bundled CONTENT, and since ruling R4 they
 * ship as a runtime asset: `<package root>/assets/version-updates` (the
 * former `ops/updates`), one layout everywhere. A wrong answer fails
 * SILENTLY -- a missing directory is legitimately "no notes this release" --
 * so both the shape and the real checkout answer are pinned. The tests lane
 * pins the deploy shape against the committed tree
 * (`platform-tests/unit/update-gate.test.ts`).
 */

describe("where the shipped release notes are", () => {
  it("answers the package's assets/version-updates, and no dead layout", () => {
    const packageRoot = path.join("/tmp", "shipped-updates-shape", "pkg");
    expect(playerOneShippedUpdatesDirCandidates(packageRoot)).toEqual([
      path.resolve(packageRoot, "assets", "version-updates"),
    ]);
  });

  it("has no candidates without a package root", () => {
    expect(playerOneShippedUpdatesDirCandidates(null)).toEqual([]);
  });

  it("resolves the repo's committed notes when this suite runs from a checkout", () => {
    const resolved = resolvePlayerOneShippedUpdatesDir();
    expect(resolved.endsWith(path.join("assets", "version-updates"))).toBe(true);
    // The committed tree is really there -- an empty resolve would auto-clear
    // every release note silently.
    expect(fs.existsSync(resolved)).toBe(true);
  });
});

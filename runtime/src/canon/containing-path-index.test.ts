import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createContainingPathIndex,
  findContaining,
  relativeWithin,
  resolveCanonicalPathSync,
  type ContainingPathMatch,
} from "./paths.js";

type TestEntry = { id: string; root: string };

/** Reference implementation: the original O(N) `relativeWithin` loop. */
function referenceMatch(
  entries: readonly TestEntry[],
  candidate: string,
  opts: { excludeSelf?: boolean; realpath?: boolean; rankBy?: "raw" | "comparable" } = {},
): ContainingPathMatch<TestEntry> | null {
  const rank = (root: string) => (opts.rankBy === "comparable" ? path.resolve(root).length : root.length);
  let best: ContainingPathMatch<TestEntry> | null = null;
  let bestLen = -1;
  for (const entry of entries) {
    const relative = relativeWithin(entry.root, candidate, { realpath: opts.realpath });
    if (relative === null) {
      continue;
    }
    if (opts.excludeSelf && relative === "") {
      continue;
    }
    const len = rank(entry.root);
    if (!best || len > bestLen) {
      best = { entry, root: entry.root, relative };
      bestLen = len;
    }
  }
  return best;
}

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("createContainingPathIndex", () => {
  it("matches the reference relativeWithin loop across nested, symlinked, deleted, and case-different paths", () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "containing-index-equiv-")));
    tempDirs.push(base);

    const realRoot = path.join(base, "real");
    const outer = path.join(realRoot, "outer");
    const inner = path.join(outer, "inner");
    const deep = path.join(inner, "deep");
    const sibling = path.join(realRoot, "outer-extra");
    const caseUpper = path.join(realRoot, "MixedCase");
    const caseLower = path.join(realRoot, "mixedcase");
    const otherTarget = path.join(realRoot, "other-workspace-with-very-long-name");
    const linkAlias = path.join(base, "symlink-alias-to-real");
    const longInnerLink = path.join(base, "very-long-symlink-pointing-to-inner-dir");

    for (const dir of [deep, sibling, caseUpper, otherTarget]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    // On case-sensitive filesystems, create a distinct lowercase sibling dir.
    try {
      fs.mkdirSync(caseLower, { recursive: true });
    } catch {
      // case-insensitive filesystem: already exists as MixedCase
    }

    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(realRoot, linkAlias, linkType);
    fs.symlinkSync(inner, longInnerLink, linkType);

    // Live files and a symlink inside `outer` pointing to `otherTarget`
    const existingLeaf = path.join(deep, "note.md");
    fs.writeFileSync(existingLeaf, "hello");
    const crossSymlink = path.join(outer, "link-to-other");
    fs.symlinkSync(otherTarget, crossSymlink, linkType);
    fs.writeFileSync(path.join(otherTarget, "target.md"), "world");

    // A deleted subtree under both real and symlinked paths (missing dirs + missing file)
    const deletedSubdir = path.join(outer, "tmp", "gone-folder", "nested");
    fs.mkdirSync(deletedSubdir, { recursive: true });
    const deletedLeaf = path.join(deletedSubdir, "removed.txt");
    fs.writeFileSync(deletedLeaf, "bye");
    fs.rmSync(path.join(outer, "tmp"), { recursive: true, force: true });

    const entries: TestEntry[] = [
      { id: "outer", root: outer },
      { id: "inner", root: inner },
      { id: "deep", root: deep },
      { id: "sibling", root: sibling },
      { id: "caseUpper", root: caseUpper },
      { id: "otherTarget", root: otherTarget },
      { id: "linkAliasOuter", root: path.join(linkAlias, "outer") },
      { id: "longInnerLink", root: longInnerLink },
      // Duplicate exact root to verify first-entry tie-break
      { id: "outerDup", root: outer },
    ];

    const candidates = [
      // Exact roots
      outer,
      inner,
      deep,
      sibling,
      caseUpper,
      path.join(linkAlias, "outer"),
      longInnerLink,
      // Nested files
      existingLeaf,
      path.join(outer, "top.md"),
      path.join(inner, "mid.md"),
      // Sibling prefix trap
      path.join(sibling, "file.md"),
      // Symlinked candidate paths pointing to real roots
      path.join(linkAlias, "outer", "top.md"),
      path.join(linkAlias, "outer", "inner", "deep", "note.md"),
      path.join(longInnerLink, "deep", "note.md"),
      // Cross-root symlink inside outer
      path.join(crossSymlink, "target.md"),
      // Deleted tree (missing intermediate folders + missing leaf, real and via symlink)
      deletedLeaf,
      path.join(linkAlias, "outer", "tmp", "gone-folder", "nested", "removed.txt"),
      path.join(deletedSubdir, "sub-a", "sub-b", "vanished.bin"),
      // Case-different paths
      path.join(caseUpper, "Doc.md"),
      path.join(caseLower, "Doc.md"),
      path.join(realRoot, "OUTER", "top.md"),
      // Outside all roots
      base,
      path.join(base, "unregistered", "file.md"),
      path.parse(base).root,
    ];

    for (const realpath of [true, false]) {
      for (const rankBy of ["raw", "comparable"] as const) {
        const index = createContainingPathIndex(entries, (e) => e.root, { realpath, rankBy });
        for (const excludeSelf of [false, true]) {
          for (const candidate of candidates) {
            const expected = referenceMatch(entries, candidate, { excludeSelf, realpath, rankBy });
            const actual = index.match(candidate, { excludeSelf });
            expect(
              actual,
              `realpath=${realpath} rankBy=${rankBy} excludeSelf=${excludeSelf} candidate=${candidate}`,
            ).toEqual(expected);

            // Also verify pre-supplied canonicalCandidate gives the exact same result.
            if (realpath) {
              const actualWithCanonical = index.match(candidate, {
                excludeSelf,
                canonicalCandidate: resolveCanonicalPathSync(candidate),
              });
              expect(
                actualWithCanonical,
                `with canonicalCandidate rankBy=${rankBy} excludeSelf=${excludeSelf} candidate=${candidate}`,
              ).toEqual(expected);
            }
          }
        }
      }
    }
  });

  it("matches findContaining when rankBy is comparable", () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "containing-index-find-")));
    tempDirs.push(base);
    const outer = path.join(base, "ws");
    const inner = path.join(outer, "sub");
    fs.mkdirSync(inner, { recursive: true });
    const roots = [`${outer}${path.sep}`, inner];
    const index = createContainingPathIndex(roots, (r) => r, { rankBy: "comparable" });

    for (const candidate of [path.join(outer, "a.md"), path.join(inner, "b.md"), base]) {
      const expected = findContaining(roots, candidate);
      const actual = index.match(candidate);
      expect(actual ? { root: actual.root, relative: actual.relative } : null).toEqual(expected);
    }
  });

  it("bounds realpathSync syscalls to O(1) per lookup (0 with canonicalCandidate) at mai scale", () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "containing-index-syscalls-")));
    tempDirs.push(base);
    const workspacesRoot = path.join(base, "workspaces");
    const aliasRoot = path.join(base, "openclaw-alias");
    fs.mkdirSync(workspacesRoot, { recursive: true });
    fs.symlinkSync(workspacesRoot, aliasRoot, process.platform === "win32" ? "junction" : "dir");

    const wsEntries: TestEntry[] = [];
    for (let i = 0; i < 359; i++) {
      const id = i === 0 ? "daedalus" : `ws-${i}`;
      const dir = path.join(workspacesRoot, id);
      fs.mkdirSync(dir, { recursive: true });
      wsEntries.push({ id, root: dir });
    }

    const msEntries: TestEntry[] = [];
    const msBase = path.join(workspacesRoot, "memory-systems", "memories");
    fs.mkdirSync(msBase, { recursive: true });
    for (let i = 0; i < 98; i++) {
      const id = `ms-${i}`;
      const realDir = path.join(msBase, id, "memory");
      fs.mkdirSync(realDir, { recursive: true });
      msEntries.push({ id, root: path.join(aliasRoot, "memory-systems", "memories", id, "memory") });
    }

    // Build indexes once (canonicalisation happens here, not per event).
    const wsIndex = createContainingPathIndex(wsEntries, (e) => e.root);
    const msIndex = createContainingPathIndex(msEntries, (e) => e.root);
    expect(msIndex.hasCanonicalAlias).toBe(true);

    const realpathSpy = vi.spyOn(fs, "realpathSync");

    // 1) Watcher hot path with pre-resolved canonicalCandidate: ZERO realpathSync calls
    //    across 1,000 deleted-tree events against 359 workspaces + 98 symlinked memory systems.
    for (let i = 0; i < 1_000; i++) {
      const deletedPath = path.join(workspacesRoot, "daedalus", "tmp", `gwt-${i % 20}`, `f-${i}.txt`);
      const wsHit = wsIndex.match(deletedPath, { canonicalCandidate: deletedPath });
      const msHit = msIndex.match(deletedPath, { excludeSelf: true, canonicalCandidate: deletedPath });
      expect(wsHit?.entry.id).toBe("daedalus");
      expect(msHit).toBeNull();
    }
    expect(realpathSpy).toHaveBeenCalledTimes(0);

    // Also matches a file inside a symlinked memory system with ZERO realpathSync calls!
    const msFile = path.join(msBase, "ms-42", "memory", "inbox", "note.md");
    const msDirectHit = msIndex.match(msFile, { excludeSelf: true, canonicalCandidate: msFile });
    expect(msDirectHit?.entry.id).toBe("ms-42");
    expect(msDirectHit?.relative).toBe(path.join("inbox", "note.md"));
    expect(realpathSpy).toHaveBeenCalledTimes(0);

    // 2) General caller without canonicalCandidate: at most 1 realpathSync per lookup
    //    (O(1) in number of roots, vs 2 * 457 = 914 in the old loop).
    realpathSpy.mockClear();
    const deletedMiss = path.join(workspacesRoot, "daedalus", "tmp", "gone", "f.txt");
    expect(msIndex.match(deletedMiss, { excludeSelf: true })).toBeNull();
    expect(realpathSpy.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

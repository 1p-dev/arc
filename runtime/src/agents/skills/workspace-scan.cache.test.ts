import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// #678: on tenant-1a2b3c4e the `skills` strand of context_search timed out at its
// 2000 ms budget on every call, warm or cold, while every other in-process
// strand answered in under 600 ms. The strand's only filesystem work is
// `discoverWorkspaceSkills`, which walked the calling agent's whole workspace
// to depth 2 on EVERY call, one awaited `readdir` after another, with nothing
// memoised between calls. The tenant's `main` workspace is 135 directories at
// that depth; mai's is 271 and answers in 48 ms. What differs is not the size
// of the walk but the cost of an await: a sequential walk pays one trip
// through the event loop per directory, and on a tenant serving turns each
// trip costs tens of milliseconds instead of a tenth of one.
//
// So the two things worth pinning are counts, not clocks: how many directory
// reads a repeat search costs (none), and how many SEQUENTIAL rounds of reads
// one cold walk costs (a handful, bounded by the depth, not by the tree).
const walk = vi.hoisted(() => ({
  root: "",
  readdirs: 0,
  inFlight: 0,
  rounds: 0,
  reset(root: string) {
    this.root = root;
    this.readdirs = 0;
    this.inFlight = 0;
    this.rounds = 0;
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: async (target: unknown, ...rest: unknown[]) => {
      const counted = typeof target === "string" && walk.root !== "" && target.startsWith(walk.root);
      if (counted) {
        walk.readdirs += 1;
        // A read that starts while nothing else is in flight opens a new
        // sequential round. A parallel walk opens one round per tree level;
        // a sequential one opens a round per directory.
        if (walk.inFlight === 0) {
          walk.rounds += 1;
        }
        walk.inFlight += 1;
      }
      try {
        return await (actual.readdir as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
      } finally {
        if (counted) {
          walk.inFlight -= 1;
        }
      }
    },
  };
});

import { discoverWorkspaceSkills, resetSearchIndexForTest, searchSkills } from "./sync.js";

/** The tenant's `main` workspace is 135 directories at depth <= 2; mai's is 271. */
const DEPTH1_DIRS = 60;
const DEPTH2_DIRS_EACH = 3;
// Every directory at depth 0, 1 and 2 is read: the root, the filler directories
// plus `skills/`, their subdirectories plus `skills/alpha/`.
const EXPECTED_READDIRS = 1 + (DEPTH1_DIRS + 1) + (DEPTH1_DIRS * DEPTH2_DIRS_EACH + 1);

const tempDirs: string[] = [];

function writeSkill(dir: string, name: string, description: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.\n`, "utf-8");
}

function makeWorkspace(): string {
  const workspaceDir = mkdtempSync(path.join(os.tmpdir(), "ws-scan-678-"));
  tempDirs.push(workspaceDir);
  // Ordinary agent content: the walk has no way to tell it from a skill tree.
  for (let i = 0; i < DEPTH1_DIRS; i++) {
    for (let j = 0; j < DEPTH2_DIRS_EACH; j++) {
      mkdirSync(path.join(workspaceDir, `dir-${i}`, `sub-${j}`), { recursive: true });
    }
  }
  writeSkill(path.join(workspaceDir, "skills", "alpha"), "alpha", "The workspace-local alpha skill.");
  return workspaceDir;
}

// Every case builds its own temp workspace, so the per-workspace scan cache
// never carries between them; only the process-global skill index has to be
// cleared so a sibling suite's entries cannot join these results.
beforeEach(() => {
  resetSearchIndexForTest();
});

afterEach(() => {
  walk.reset("");
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("workspace skill scan (#678)", () => {
  it("walks the workspace once and serves the next search from the cache", async () => {
    const workspaceDir = makeWorkspace();
    walk.reset(workspaceDir);

    const first = await discoverWorkspaceSkills(workspaceDir);
    const afterFirst = walk.readdirs;
    const second = await discoverWorkspaceSkills(workspaceDir);

    expect(first.map((skill) => skill.name)).toEqual(["alpha"]);
    expect(second.map((skill) => skill.name)).toEqual(["alpha"]);
    expect(afterFirst).toBe(EXPECTED_READDIRS);
    // The whole point: a second search costs no directory reads at all.
    expect(walk.readdirs - afterFirst).toBe(0);
  });

  it("walks the workspace once for searches that ask at the same moment", async () => {
    const workspaceDir = makeWorkspace();
    walk.reset(workspaceDir);

    // As the two angles of one context_search do.
    const found = await Promise.all([
      searchSkills("alpha workspace-local skill", 5, workspaceDir),
      searchSkills("the alpha skill", 5, workspaceDir),
    ]);

    expect(found.map((skills) => skills.map((skill) => skill.name))).toEqual([["alpha"], ["alpha"]]);
    expect(walk.readdirs).toBe(EXPECTED_READDIRS);
  });

  it("reads sibling directories together, so a cold walk costs rounds not directories", async () => {
    const workspaceDir = makeWorkspace();
    walk.reset(workspaceDir);

    await discoverWorkspaceSkills(workspaceDir);

    expect(walk.readdirs).toBe(EXPECTED_READDIRS);
    // One round per level, and a level opens before the last read of the
    // level above has settled, so this fixture opens two; the slack is for a
    // host that separates them. A sequential walk of it opens 243.
    expect(walk.rounds).toBeLessThanOrEqual(6);
  });

  it("re-walks when the workspace skills directory changes", async () => {
    const workspaceDir = makeWorkspace();
    const skillsRoot = path.join(workspaceDir, "skills");
    walk.reset(workspaceDir);

    await discoverWorkspaceSkills(workspaceDir);
    writeSkill(path.join(skillsRoot, "beta"), "beta", "The workspace-local beta skill.");
    // mtimeMs is a float of milliseconds: two writes inside one millisecond
    // make the change unobservable to the gate. Stamp the change forward so
    // the test pins the invalidation rather than the clock's resolution.
    const later = new Date(Date.now() + 10_000);
    utimesSync(skillsRoot, later, later);

    const after = await discoverWorkspaceSkills(workspaceDir);

    expect(after.map((skill) => skill.name).toSorted()).toEqual(["alpha", "beta"]);
  });

  it("costs the skills strand no workspace reads on a repeat query", async () => {
    const workspaceDir = makeWorkspace();
    walk.reset(workspaceDir);

    const first = await searchSkills("alpha workspace-local skill", 5, workspaceDir);
    const afterFirst = walk.readdirs;
    const second = await searchSkills("alpha workspace-local skill", 5, workspaceDir);

    expect(first.map((skill) => skill.name)).toEqual(["alpha"]);
    expect(second.map((skill) => skill.name)).toEqual(["alpha"]);
    expect(walk.readdirs - afterFirst).toBe(0);
  });
});

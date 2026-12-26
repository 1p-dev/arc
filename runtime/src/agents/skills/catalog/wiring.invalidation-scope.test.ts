import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneManagedSkillsDir } from "../../../canon/paths.js";
import { getSkillsInvalidationEpoch } from "../invalidation-epoch.js";
import { getSkillsSnapshotVersion } from "../refresh.js";
import { catalogWorkspaceSkillFileByDir, ensureSkillCatalog, resetSkillCatalogForTest } from "./wiring.js";

/**
 * What a catalog change invalidates (#843).
 *
 * The shared skill-list caches in `workspace.ts` are keyed on the invalidation
 * epoch, and they cover the shared roots only: bundled, managed, personal,
 * extra. A workspace's own `skills/` is never in them. The catalog used to bump
 * the epoch for ANY source change, and it first sees an agent's workspace when
 * a turn resolves a skill in it, so that turn invalidated every shared list and
 * the next turn of every agent re-walked the bundled root (171 skills, ~110 ms
 * of blocked loop on a hosted runner) on the event loop. The battery's
 * turn-path lane caught it as a turn whose synchronous prefix had quadrupled.
 *
 * A change confined to workspace sources now moves only those workspaces'
 * snapshot versions, as a watcher event under `<ws>/skills` already did; a
 * change in a shared root still moves everything.
 */

let home: string;
let workspaceDir: string;
const previous = {
  PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
};

function writeSkill(root: string, name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  fs.writeFileSync(
    file,
    `---\nname: ${name}\ndescription: ${name} for the invalidation-scope test\n---\n\n# ${name}\n`,
  );
  return file;
}

/** Past the millisecond the last version bump used, so a bump is visible as a larger number. */
async function nextMillisecond(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-invalidation-scope-"));
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = path.join(home, "state");
  fs.mkdirSync(path.join(home, ".1p"), { recursive: true });
  workspaceDir = path.join(home, "workspaces", "scope-probe");
  fs.mkdirSync(workspaceDir, { recursive: true });
  resetSkillCatalogForTest();
  vi.spyOn(console, "log").mockImplementation(() => {});
  // The boot's catalog build: with no snapshot on disk it rescans the shared
  // roots and bumps everything once, which is not what is under test.
  await ensureSkillCatalog();
});

afterAll(() => {
  resetSkillCatalogForTest();
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
});

describe("what a skill catalog change invalidates", () => {
  it("a workspace the catalog first sees on a turn moves only that workspace's snapshot version", async () => {
    const skillFile = writeSkill(path.join(workspaceDir, "skills"), "scope-probe-skill");
    const epochBefore = getSkillsInvalidationEpoch();
    const globalBefore = getSkillsSnapshotVersion();
    await nextMillisecond();

    // The turn-path call: the prompt build resolves a skill body in the
    // agent's workspace, which registers and scans that workspace.
    expect(await catalogWorkspaceSkillFileByDir(workspaceDir, "scope-probe-skill")).toBe(skillFile);

    expect(getSkillsInvalidationEpoch(), "the shared list caches are untouched").toBe(epochBefore);
    expect(getSkillsSnapshotVersion(), "other workspaces' snapshots stay fresh").toBe(globalBefore);
    expect(getSkillsSnapshotVersion(workspaceDir), "this workspace's snapshots go stale").toBeGreaterThan(globalBefore);
  });

  it("a sweep that finds only a workspace change stays scoped to that workspace", async () => {
    const catalog = await ensureSkillCatalog();
    writeSkill(path.join(workspaceDir, "skills"), "scope-probe-second");
    const epochBefore = getSkillsInvalidationEpoch();
    const workspaceBefore = getSkillsSnapshotVersion(workspaceDir);
    await nextMillisecond();

    expect(await catalog.sweep()).toEqual(["workspace:scope-probe"]);

    expect(getSkillsInvalidationEpoch()).toBe(epochBefore);
    expect(getSkillsSnapshotVersion(workspaceDir)).toBeGreaterThan(workspaceBefore);
  });

  it("a change in a shared root still invalidates every shared list (the control)", async () => {
    const catalog = await ensureSkillCatalog();
    writeSkill(resolvePlayerOneManagedSkillsDir(), "scope-probe-shared");
    const epochBefore = getSkillsInvalidationEpoch();
    const globalBefore = getSkillsSnapshotVersion();
    await nextMillisecond();

    expect(await catalog.sweep()).toContain("bundled");

    expect(getSkillsInvalidationEpoch()).toBeGreaterThan(epochBefore);
    expect(getSkillsSnapshotVersion()).toBeGreaterThan(globalBefore);
  });
});

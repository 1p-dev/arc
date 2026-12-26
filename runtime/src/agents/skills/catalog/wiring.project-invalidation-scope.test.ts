import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getSkillsInvalidationEpoch } from "../invalidation-epoch.js";
import { getSkillsSnapshotVersion } from "../refresh.js";
import { isSkillsSnapshotStale } from "../session-snapshot-policy.js";
import { ensureSkillCatalog, resetSkillCatalogForTest } from "./wiring.js";

/**
 * What a change in a PROJECT's skills invalidates (#854), the other half of
 * #843's workspace rule (`wiring.invalidation-scope.test.ts`).
 *
 * Project libraries load uncached (`player-one-project` is not `shareable`), so the
 * shared skill-list caches never hold them, and only a session in that project
 * reads them. A project change used to bump the shared epoch and the global
 * snapshot version like any shared root, so every agent's next turn re-walked
 * the bundled root (171 skills). It now moves only that project's snapshot
 * version, which the sessions in the project read with their workspace's.
 */

let home: string;
let workspaceDir: string;
let projectSkills: string;
const PROJECT = "p-scope";
const OTHER_PROJECT = "p-elsewhere";
const previous = {
  PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
};

function writeSkill(root: string, name: string): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} for the project invalidation-scope test\n---\n\n# ${name}\n`,
  );
}

/** Past the millisecond the last version bump used, so a bump is visible as a larger number. */
async function nextMillisecond(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-project-scope-"));
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = path.join(home, "state");
  fs.mkdirSync(path.join(home, ".1p"), { recursive: true });
  workspaceDir = path.join(home, "workspaces", "project-member");
  fs.mkdirSync(workspaceDir, { recursive: true });
  // The catalog registers project libraries that exist when it starts.
  projectSkills = path.join(home, "state", "projects", PROJECT, "skills");
  fs.mkdirSync(projectSkills, { recursive: true });
  resetSkillCatalogForTest();
  vi.spyOn(console, "log").mockImplementation(() => {});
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

describe("what a project skill change invalidates", () => {
  it("moves only that project's snapshot version, not the shared lists or anyone else's snapshots", async () => {
    const catalog = await ensureSkillCatalog();
    writeSkill(projectSkills, "project-scope-probe");
    const epochBefore = getSkillsInvalidationEpoch();
    const globalBefore = getSkillsSnapshotVersion();
    const workspaceBefore = getSkillsSnapshotVersion(workspaceDir);
    const projectBefore = getSkillsSnapshotVersion(workspaceDir, [PROJECT]);
    await nextMillisecond();

    expect(await catalog.sweep()).toEqual([`project:${PROJECT}:skills`]);

    expect(getSkillsInvalidationEpoch(), "the shared list caches are untouched").toBe(epochBefore);
    expect(getSkillsSnapshotVersion(), "sessions outside any project stay fresh").toBe(globalBefore);
    expect(getSkillsSnapshotVersion(workspaceDir), "the workspace alone stays fresh").toBe(workspaceBefore);
    expect(getSkillsSnapshotVersion(workspaceDir, [OTHER_PROJECT]), "another project's sessions stay fresh").toBe(
      workspaceBefore,
    );
    expect(getSkillsSnapshotVersion(workspaceDir, [PROJECT]), "this project's sessions go stale").toBeGreaterThan(
      projectBefore,
    );

    // The predicate the three snapshot builders apply, fed as they now feed it.
    const staleFor = (projectId: string | undefined) =>
      isSkillsSnapshotStale({
        snapshot: { version: projectBefore, ...(projectId ? { projectId } : {}) },
        snapshotVersion: getSkillsSnapshotVersion(workspaceDir, projectId ? [projectId] : []),
        projectId,
      });
    expect(staleFor(PROJECT)).toBe(true);
    expect(staleFor(OTHER_PROJECT)).toBe(false);
    expect(staleFor(undefined)).toBe(false);
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSkillsInvalidationEpoch } from "./invalidation-epoch.js";
import { ensureSkillsWatcher, getSkillsSnapshotVersion } from "./refresh.js";

/**
 * The skills watcher against the REAL chokidar, on a real tree (#751).
 *
 * Its sibling `refresh.test.ts` mocks chokidar, which is right for the burst
 * and scope logic and is exactly why nobody noticed this watcher had been mute
 * since chokidar 4 removed glob support: it asserted the target STRINGS and
 * those strings were globs. A test that cannot tell a watched tree from an
 * unwatched one is not a test of a watcher. Nothing is mocked here.
 *
 * Deliberately NOT covered: a root that does not exist when watching starts.
 * Probed against the installed chokidar 5 and it produces no events when that
 * root is later created, so the watcher cannot be what makes a late-arriving
 * managed root visible. The shared-cache change in `workspace.ts` is -- it
 * declines to memoise a root that is not on disk, so the very next read finds
 * it.
 */

const tempRoots: string[] = [];
const watchedWorkspaces: string[] = [];

function makeTempRoot(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeSkill(root: string, name: string, body = "body"): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  fs.writeFileSync(file, ["---", `name: ${name}`, `description: ${name}.`, "---", "", body, ""].join("\n"), "utf-8");
  return file;
}

/** The documented way to stop one: re-ensure it with watching switched off. */
function stopWatcher(workspaceDir: string): void {
  ensureSkillsWatcher({ workspaceDir, config: { skills: { load: { watch: false } } } as never });
}

/** Poll until the epoch moves, or give up. Real fs events have no callback. */
async function waitForEpoch(from: number, timeoutMs = 8000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const now = getSkillsInvalidationEpoch();
    if (now > from) {
      return now;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return getSkillsInvalidationEpoch();
}

afterEach(() => {
  for (const workspaceDir of watchedWorkspaces.splice(0)) {
    stopWatcher(workspaceDir);
  }
  vi.unstubAllEnvs();
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A workspace with its own `skills/`, and a HOME with nothing in it, so the
 * watcher's other roots cannot reach this machine's real trees.
 */
function makeWatchedWorkspace(): { workspaceDir: string; skillsDir: string } {
  const root = makeTempRoot("refresh-real-watch-");
  const home = path.join(root, "home");
  const workspaceDir = path.join(root, "ws");
  const skillsDir = path.join(workspaceDir, "skills");
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.mkdirSync(path.join(home, ".1p", "skills"), { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("PLAYER_ONE_HOME", "");
  vi.stubEnv("PLAYER_ONE_HOME", "");
  vi.stubEnv("PLAYER_ONE_STATE_DIR", "");
  vi.stubEnv("PLAYER_ONE_STATE_DIR", "");
  return { workspaceDir, skillsDir };
}

describe("the skills watcher, against the real chokidar", () => {
  it("sees a SKILL.md edited in a watched root", async () => {
    const { workspaceDir, skillsDir } = makeWatchedWorkspace();
    const skillFile = writeSkill(skillsDir, "alpha");

    ensureSkillsWatcher({ workspaceDir });
    watchedWorkspaces.push(workspaceDir);
    // The watcher's initial scan is asynchronous; give it a moment to arm
    // before touching the tree, or the edit races `ready`.
    await new Promise((resolve) => setTimeout(resolve, 600));

    const before = getSkillsSnapshotVersion(workspaceDir);
    fs.writeFileSync(skillFile, "---\nname: alpha\ndescription: alpha.\n---\n\nedited\n", "utf-8");

    const deadline = Date.now() + 8000;
    while (getSkillsSnapshotVersion(workspaceDir) <= before && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // Before the fix this assertion was unreachable: the glob targets matched
    // nothing, so no edit anywhere ever produced an event.
    expect(getSkillsSnapshotVersion(workspaceDir)).toBeGreaterThan(before);
  }, 20_000);

  it("sees a skill ADDED to a watched root, one directory down", async () => {
    const { workspaceDir, skillsDir } = makeWatchedWorkspace();
    writeSkill(skillsDir, "alpha");

    ensureSkillsWatcher({ workspaceDir });
    watchedWorkspaces.push(workspaceDir);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const before = getSkillsSnapshotVersion(workspaceDir);
    writeSkill(skillsDir, "beta");

    const deadline = Date.now() + 8000;
    while (getSkillsSnapshotVersion(workspaceDir) <= before && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(getSkillsSnapshotVersion(workspaceDir)).toBeGreaterThan(before);
  }, 20_000);

  it("bumps the shared epoch for the MANAGED root, which is not workspace-local", async () => {
    const { workspaceDir } = makeWatchedWorkspace();
    const managedDir = path.join(process.env.HOME ?? "", ".1p", "skills");
    expect(fs.existsSync(managedDir)).toBe(true);

    ensureSkillsWatcher({ workspaceDir });
    watchedWorkspaces.push(workspaceDir);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const before = getSkillsInvalidationEpoch();
    writeSkill(managedDir, "managed-one");

    // The managed tree is shared, so its changes must reach the epoch every
    // reader of the shared cache keys on -- not just this workspace's version.
    expect(await waitForEpoch(before)).toBeGreaterThan(before);
  }, 20_000);

  it("stays quiet for a companion file and for anything buried below a skill", async () => {
    const { workspaceDir, skillsDir } = makeWatchedWorkspace();
    writeSkill(skillsDir, "alpha");
    const buried = path.join(skillsDir, "alpha", "deep", "deeper");
    fs.mkdirSync(buried, { recursive: true });

    ensureSkillsWatcher({ workspaceDir });
    watchedWorkspaces.push(workspaceDir);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const beforeVersion = getSkillsSnapshotVersion(workspaceDir);
    const beforeEpoch = getSkillsInvalidationEpoch();
    fs.writeFileSync(path.join(skillsDir, "alpha", "reference.md"), "a companion file\n", "utf-8");
    fs.writeFileSync(path.join(buried, "SKILL.md"), "---\nname: buried\n---\n", "utf-8");
    await new Promise((resolve) => setTimeout(resolve, 1500));

    // This is the half that makes the watch affordable on a tenant carrying
    // 160+ skill directories: a dataset or a companion file inside a skill
    // must not re-mark every session's snapshot stale.
    expect(getSkillsSnapshotVersion(workspaceDir)).toBe(beforeVersion);
    expect(getSkillsInvalidationEpoch()).toBe(beforeEpoch);
  }, 20_000);
});

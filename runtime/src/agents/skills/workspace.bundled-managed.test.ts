/**
 * The bundled root is read only for skills the managed root lacks (#854).
 *
 * The bundled root is the shipped tree (`<package>/assets/skills`, immutable
 * in the image); the managed root (`<config home>/skills`) is skills-sync's
 * copy of it, plus forge packs and operator skills, and it wins every name
 * they share. On a synced instance the two hold the same 171 skills, so the
 * loader walked, stat'd, read and parsed each one twice on every miss of the
 * shared list cache, for a bundled list that the managed one then overwrote
 * entirely. The bundled root still matters before the first sync, on a box
 * that never syncs, and for a shipped skill whose managed copy is gone, and
 * those cases are pinned here too.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearWorkspaceSkillCachesForTest, loadWorkspaceSkillEntries } from "./workspace.js";

const loadedDirs = vi.hoisted(() => [] as string[]);

vi.mock("@earendil-works/pi-coding-agent/core/skills", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent/core/skills")>();
  return {
    ...actual,
    loadSkillsFromDir: (params: Parameters<typeof actual.loadSkillsFromDir>[0]) => {
      loadedDirs.push(params.dir);
      return actual.loadSkillsFromDir(params);
    },
  };
});

const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(root: string, name: string): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\n\nBody.\n`);
}

function readFromBundled(bundled: string): string[] {
  return loadedDirs.filter((dir) => dir === bundled || dir.startsWith(`${bundled}${path.sep}`));
}

beforeEach(() => {
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_BUNDLED_PLUGINS_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = makeTempDir("skills-bm-state-");
  process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = "/nonexistent/bundled/plugins";
  clearWorkspaceSkillCachesForTest();
  loadedDirs.length = 0;
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("the bundled and managed skill roots", () => {
  it("skips the bundled root when the managed root holds every skill in it", () => {
    const bundled = makeTempDir("skills-bm-bundled-");
    const managed = makeTempDir("skills-bm-managed-");
    for (const name of ["alpha", "beta"]) {
      writeSkill(bundled, name);
      writeSkill(managed, name);
    }
    writeSkill(managed, "forge-pack");

    const entries = loadWorkspaceSkillEntries(makeTempDir("skills-bm-ws-"), {
      bundledSkillsDir: bundled,
      managedSkillsDir: managed,
    });

    expect(readFromBundled(bundled)).toEqual([]);
    expect(
      entries
        .map((entry) => [entry.skill.name, entry.skill.sourceInfo.source] as const)
        .toSorted((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])),
    ).toEqual([
      ["alpha", "player-one-managed"],
      ["beta", "player-one-managed"],
      ["forge-pack", "player-one-managed"],
    ]);
  });

  it("still reads the bundled root for a shipped skill whose managed copy is missing", () => {
    const bundled = makeTempDir("skills-bm-bundled-");
    const managed = makeTempDir("skills-bm-managed-");
    writeSkill(bundled, "alpha");
    writeSkill(bundled, "beta");
    writeSkill(managed, "alpha");

    const entries = loadWorkspaceSkillEntries(makeTempDir("skills-bm-ws-"), {
      bundledSkillsDir: bundled,
      managedSkillsDir: managed,
    });

    expect(readFromBundled(bundled).length).toBeGreaterThan(0);
    expect(
      entries
        .map((entry) => [entry.skill.name, entry.skill.sourceInfo.source] as const)
        .toSorted((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])),
    ).toEqual([
      ["alpha", "player-one-managed"],
      ["beta", "player-one-bundled"],
    ]);
  });

  it("still reads the bundled root before anything is synced", () => {
    const bundled = makeTempDir("skills-bm-bundled-");
    const managed = path.join(makeTempDir("skills-bm-home-"), "skills");
    writeSkill(bundled, "alpha");

    const entries = loadWorkspaceSkillEntries(makeTempDir("skills-bm-ws-"), {
      bundledSkillsDir: bundled,
      managedSkillsDir: managed,
    });

    expect(entries.map((entry) => [entry.skill.name, entry.skill.sourceInfo.source])).toEqual([
      ["alpha", "player-one-bundled"],
    ]);
  });
});

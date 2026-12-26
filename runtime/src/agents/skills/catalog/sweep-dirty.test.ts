import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bumpSkillsSnapshotVersion } from "../refresh.js";
import { resetSkillCatalogScanCountersForTests, skillCatalogScanCounters } from "./scan.js";
import { SkillCatalog, sourceKey } from "./service.js";
import type { SourceId } from "./types.js";
import { ensureSkillCatalog, resetSkillCatalogForTest } from "./wiring.js";

let base: string;
const previousEnv = {
  PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
};

async function writeSkill(rootDir: string, name: string, body = "does things"): Promise<string> {
  const dir = path.join(rootDir, name);
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  await fsp.writeFile(file, `---\nname: ${name}\ndescription: "${body}"\n---\n${body}\n`);
  return file;
}

async function ageDir(dir: string, ageMs = 10_000): Promise<void> {
  const past = (Date.now() - ageMs) / 1000;
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await ageDir(full, ageMs);
      } else if (entry.isFile()) {
        await fsp.utimes(full, past, past);
      }
    }
    await fsp.utimes(dir, past, past);
  } catch {
    // absent dir
  }
}

beforeEach(async () => {
  base = await fsp.mkdtemp(path.join(os.tmpdir(), "skill-catalog-dirty-sweep-"));
  resetSkillCatalogScanCountersForTests();
});

afterEach(async () => {
  resetSkillCatalogForTest();
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  await fsp.rm(base, { recursive: true, force: true });
});

describe("SkillCatalog dirtyOnly sweep and watcher integration", () => {
  it("skips readdir and child stats on unchanged roots, and scans only moved or dirty roots", async () => {
    const sources: SourceId[] = [];
    for (let i = 0; i < 10; i += 1) {
      const ref = { kind: "workspace" as const, agentId: `agent-${i}` };
      const rootDir = path.join(base, `ws-${i}`, "skills");
      sources.push({ key: sourceKey(ref), ref, rootDir });
      if (i < 3) {
        for (let s = 0; s < 5; s += 1) {
          await writeSkill(rootDir, `skill-${i}-${s}`, `body ${i}-${s}`);
        }
        await ageDir(rootDir);
      }
    }

    const catalog = new SkillCatalog();
    for (const source of sources) {
      catalog.registerSource(source);
    }
    await catalog.buildAll();

    // Steady-state dirtyOnly sweep: 10 root stats, 0 rootReads, 0 fileStats.
    const now = Date.now();
    resetSkillCatalogScanCountersForTests();
    expect(await catalog.sweep({ dirtyOnly: true, nowMs: now + 5 * 60_000 })).toEqual([]);
    expect(skillCatalogScanCounters.rootStats).toBe(10);
    expect(skillCatalogScanCounters.rootReads).toBe(0);
    expect(skillCatalogScanCounters.fileStats).toBe(0);

    // Adding a new skill dir moves rootDir mtime -> only that 1 source is scanned.
    await writeSkill(sources[1].rootDir, "brand-new", "fresh");
    resetSkillCatalogScanCountersForTests();
    const added = await catalog.sweep({ dirtyOnly: true, nowMs: now + 10 * 60_000 });
    expect(added).toEqual(["workspace:agent-1"]);
    // computeSourceSignature + scanSourceRoot = 2 rootReads for the 1 moved root.
    expect(skillCatalogScanCounters.rootReads).toBe(2);
    expect(catalog.resolve("brand-new", { agentId: "agent-1" })).not.toBeNull();
    await ageDir(sources[1].rootDir);
    await catalog.sweep({ dirtyOnly: true, nowMs: now + 11 * 60_000 });

    // An in-place edit plus markDirty checks only the dirty source.
    await new Promise((resolve) => setTimeout(resolve, 15));
    await writeSkill(sources[2].rootDir, "skill-2-0", "updated body");
    catalog.markDirty("workspace:agent-2");
    resetSkillCatalogScanCountersForTests();
    const dirtyChanged = await catalog.sweep({ dirtyOnly: true, nowMs: now + 15 * 60_000 });
    expect(dirtyChanged).toEqual(["workspace:agent-2"]);
    expect(skillCatalogScanCounters.rootReads).toBe(2);
    expect(catalog.resolve("skill-2-0", { agentId: "agent-2" })?.description).toBe("updated body");

    // An unwatched in-place edit is caught once fullReconcileIntervalMs elapses.
    await new Promise((resolve) => setTimeout(resolve, 15));
    await writeSkill(sources[0].rootDir, "skill-0-0", "reconciled body");
    resetSkillCatalogScanCountersForTests();
    const reconciled = await catalog.sweep({
      dirtyOnly: true,
      fullReconcileIntervalMs: 60 * 60_000,
      nowMs: now + 80 * 60_000,
    });
    expect(reconciled).toEqual(["workspace:agent-0"]);
    expect(catalog.resolve("skill-0-0", { agentId: "agent-0" })?.description).toBe("reconciled body");
  });

  it("wiring marks the affected workspace dirty on watcher events without self-dirtying on sweep", async () => {
    process.env.PLAYER_ONE_HOME = base;
    process.env.PLAYER_ONE_STATE_DIR = path.join(base, "state");
    await fsp.mkdir(path.join(base, ".1p", "workspaces", "alpha", "skills"), { recursive: true });
    await fsp.mkdir(path.join(base, ".1p", "workspaces", "beta", "skills"), { recursive: true });
    const alphaFile = await writeSkill(path.join(base, ".1p", "workspaces", "alpha", "skills"), "alpha-skill", "v1");
    await writeSkill(path.join(base, ".1p", "workspaces", "beta", "skills"), "beta-skill", "v1");
    await ageDir(base);

    vi.spyOn(console, "log").mockImplementation(() => {});
    resetSkillCatalogForTest();
    const catalog = await ensureSkillCatalog();

    // First clean dirtyOnly sweep does zero rootReads.
    const t0 = Date.now();
    resetSkillCatalogScanCountersForTests();
    expect(await catalog.sweep({ dirtyOnly: true, nowMs: t0 + 1_000 })).toEqual([]);
    expect(skillCatalogScanCounters.rootReads).toBe(0);

    // Edit alpha in place and emit the watcher event for alpha.
    await new Promise((resolve) => setTimeout(resolve, 15));
    await writeSkill(path.join(base, ".1p", "workspaces", "alpha", "skills"), "alpha-skill", "v2");
    bumpSkillsSnapshotVersion({
      workspaceDir: path.join(base, ".1p", "workspaces", "alpha"),
      reason: "watch",
      changedPath: alphaFile,
      scope: "workspace-local",
    });

    resetSkillCatalogScanCountersForTests();
    expect(await catalog.sweep({ dirtyOnly: true, nowMs: t0 + 2_000 })).toEqual(["workspace:alpha"]);
    expect(skillCatalogScanCounters.rootReads).toBe(2);
    expect(catalog.resolve("alpha-skill", { agentId: "alpha" })?.description).toBe("v2");

    // Immediately after sweep (which bumped snapshot version via onChange), self-suppression
    // ensures alpha is NOT re-dirtied; once its root mtime is aged, next sweep reads 0 roots.
    await ageDir(path.join(base, ".1p", "workspaces", "alpha", "skills"));
    await catalog.sweep({ dirtyOnly: true, nowMs: t0 + 3_000 });
    resetSkillCatalogScanCountersForTests();
    expect(await catalog.sweep({ dirtyOnly: true, nowMs: t0 + 4_000 })).toEqual([]);
    expect(skillCatalogScanCounters.rootReads).toBe(0);
  });
});

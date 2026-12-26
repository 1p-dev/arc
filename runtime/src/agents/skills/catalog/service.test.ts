import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SkillCatalog, sourceKey } from "./service.js";
import type { SourceId } from "./types.js";

let base: string;

beforeEach(async () => {
  base = await fsp.mkdtemp(path.join(os.tmpdir(), "skill-catalog-svc-"));
});

afterEach(async () => {
  await fsp.rm(base, { recursive: true, force: true });
});

async function writeSkill(rootDir: string, name: string, body = "does things", notes?: string) {
  const d = path.join(rootDir, name);
  await fsp.mkdir(d, { recursive: true });
  await fsp.writeFile(path.join(d, "SKILL.md"), `---\nname: ${name}\ndescription: "${body}"\n---\n${body}\n`);
  if (notes) {
    await fsp.writeFile(path.join(d, "NOTES.md"), notes);
  }
}

function src(kind: string, sub?: string): SourceId {
  const ref =
    kind === "role"
      ? { kind: "role" as const, role: sub }
      : kind === "workspace"
        ? { kind: "workspace" as const, agentId: sub }
        : kind === "project"
          ? { kind: "project" as const, projectId: sub, library: "skills" as const }
          : { kind: kind as "bundled" | "custom" | "child" };
  const rootDir = path.join(base, sub ? `${kind}-${sub}` : kind);
  return { key: sourceKey(ref), ref, rootDir };
}

async function buildCatalog(sources: SourceId[], opts: { snapshotPath?: string; onChange?: () => void } = {}) {
  const cat = new SkillCatalog(opts);
  for (const s of sources) {
    cat.registerSource(s);
  }
  await cat.buildAll();
  return cat;
}

describe("sourceKey", () => {
  it("produces the canonical keys the lookups depend on", () => {
    expect(sourceKey({ kind: "bundled" })).toBe("bundled");
    expect(sourceKey({ kind: "role", role: "main" })).toBe("role:main");
    expect(sourceKey({ kind: "workspace", agentId: "blake" })).toBe("workspace:blake");
    expect(sourceKey({ kind: "project", projectId: "P", library: "skills" })).toBe("project:P:skills");
  });
});

describe("build + resolve", () => {
  it("resolves by precedence across sources without any I/O at lookup time", async () => {
    const bundled = src("bundled");
    const custom = src("custom");
    const ws = src("workspace", "blake");
    await writeSkill(bundled.rootDir, "web-tools", "shipped");
    await writeSkill(custom.rootDir, "web-tools", "customized");
    await writeSkill(ws.rootDir, "web-tools", "blakes own");
    const cat = await buildCatalog([bundled, custom, ws]);

    expect(cat.resolve("web-tools", {})?.source.kind).toBe("custom");
    expect(cat.resolve("web-tools", { agentId: "blake" })?.source.kind).toBe("workspace");
    expect(cat.resolve("web-tools", { agentId: "mona" })?.source.kind).toBe("custom");
    expect(cat.chain("web-tools", { agentId: "blake" })).toHaveLength(3);
    expect(cat.resolve("absent-skill", {})).toBeNull();
  });

  it("catalogs children so policy names are resolvable even when search hides them", async () => {
    const child = src("child");
    await writeSkill(child.rootDir, "skill-learning", "child body");
    const cat = await buildCatalog([child]);
    expect(cat.resolve("skill-learning", {})?.source.kind).toBe("child");
  });

  it("empty catalog behaves and allEntries aggregates every source", async () => {
    const cat = await buildCatalog([]);
    expect(cat.allEntries()).toEqual([]);
    const bundled = src("bundled");
    await writeSkill(bundled.rootDir, "a");
    await writeSkill(bundled.rootDir, "b");
    const cat2 = await buildCatalog([bundled]);
    expect(
      cat2
        .allEntries()
        .map((e) => e.name)
        .toSorted(),
    ).toEqual(["a", "b"]);
  });
});

describe("refreshSource + sweep", () => {
  it("refreshSource reports change only when content changed", async () => {
    const custom = src("custom");
    await writeSkill(custom.rootDir, "alpha");
    const cat = await buildCatalog([custom]);
    expect(await cat.refreshSource(custom.key)).toBe(false);
    await writeSkill(custom.rootDir, "beta");
    expect(await cat.refreshSource(custom.key)).toBe(true);
    expect(cat.resolve("beta", {})).not.toBeNull();
  });

  it("sweep rescans only changed sources and fires onChange once", async () => {
    let changes = 0;
    const bundled = src("bundled");
    const custom = src("custom");
    await writeSkill(bundled.rootDir, "stable");
    await writeSkill(custom.rootDir, "alpha");
    const cat = await buildCatalog([bundled, custom], { onChange: () => changes++ });
    const initial = changes;

    expect(await cat.sweep()).toEqual([]);
    expect(changes).toBe(initial);

    await new Promise((r) => setTimeout(r, 10));
    await writeSkill(custom.rootDir, "alpha", "edited body");
    const changed = await cat.sweep();
    expect(changed).toEqual([custom.key]);
    expect(changes).toBe(initial + 1);
    expect(cat.resolve("alpha", {})?.description).toBe("edited body");
  });

  it("sweep catches removal", async () => {
    const custom = src("custom");
    await writeSkill(custom.rootDir, "gone-soon");
    const cat = await buildCatalog([custom]);
    await fsp.rm(path.join(custom.rootDir, "gone-soon"), { recursive: true });
    await cat.sweep();
    expect(cat.resolve("gone-soon", {})).toBeNull();
  });

  it("removeSource drops its entries", async () => {
    const ws = src("workspace", "blake");
    await writeSkill(ws.rootDir, "mine");
    const cat = await buildCatalog([ws]);
    expect(cat.resolve("mine", { agentId: "blake" })).not.toBeNull();
    cat.removeSource(ws.key);
    expect(cat.resolve("mine", { agentId: "blake" })).toBeNull();
  });
});

describe("note homes", () => {
  it("returns workspace then shared homes, and tracks notes-only dirs for shipped skills", async () => {
    const bundled = src("bundled");
    const custom = src("custom");
    const ws = src("workspace", "blake");
    await writeSkill(bundled.rootDir, "google-workspace", "shipped body");
    // shared notes for the shipped skill: custom dir holds ONLY NOTES.md
    await fsp.mkdir(path.join(custom.rootDir, "google-workspace"), { recursive: true });
    await fsp.writeFile(path.join(custom.rootDir, "google-workspace", "NOTES.md"), "shared lessons\n");
    await writeSkill(ws.rootDir, "google-workspace", "blake body", "blake lessons\n");
    const cat = await buildCatalog([bundled, custom, ws]);

    const homes = cat.noteHomesFor("google-workspace", { agentId: "blake" });
    expect(homes.map((h) => path.basename(path.dirname(path.dirname(h.path))))).toEqual(["workspace-blake", "custom"]);

    const shared = cat.noteHomesFor("google-workspace", { agentId: "mona" });
    expect(shared).toHaveLength(1);
    expect(shared[0]?.path).toContain("custom");
  });

  it("project bundle notes are exclusive while the project body wins", async () => {
    const custom = src("custom");
    const proj = src("project", "P");
    await fsp.mkdir(path.join(custom.rootDir, "helper"), { recursive: true });
    await fsp.writeFile(path.join(custom.rootDir, "helper", "NOTES.md"), "shared\n");
    await writeSkill(proj.rootDir, "helper", "project body", "project notes\n");
    const cat = await buildCatalog([custom, proj]);

    const inProject = cat.noteHomesFor("helper", { projectIds: ["P"] });
    expect(inProject).toHaveLength(1);
    expect(inProject[0]?.path).toContain("project-P");

    const outside = cat.noteHomesFor("helper", {});
    expect(outside).toHaveLength(1);
    expect(outside[0]?.path).toContain("custom");
  });
});

describe("snapshot warm boot", () => {
  it("round-trips: second catalog reuses every unchanged source", async () => {
    const snapshotPath = path.join(base, "state", "skills", "catalog.json");
    const bundled = src("bundled");
    const custom = src("custom");
    await writeSkill(bundled.rootDir, "alpha", "a", "alpha notes\n");
    await writeSkill(custom.rootDir, "beta");
    const cat1 = await buildCatalog([bundled, custom], { snapshotPath });
    await cat1.saveSnapshot();

    const cat2 = new SkillCatalog({ snapshotPath });
    cat2.registerSource(bundled);
    cat2.registerSource(custom);
    const { reused, rescanned } = await cat2.loadSnapshotAndValidate();
    expect(reused.toSorted()).toEqual(["bundled", "custom"]);
    expect(rescanned).toEqual([]);
    expect(cat2.resolve("alpha", {})?.description).toBe("a");
    expect(cat2.noteHomesFor("alpha", {})).toHaveLength(0); // bundled notes are not a home
  });

  it("rescans exactly the invalidated source", async () => {
    const snapshotPath = path.join(base, "catalog.json");
    const bundled = src("bundled");
    const custom = src("custom");
    await writeSkill(bundled.rootDir, "alpha");
    await writeSkill(custom.rootDir, "beta");
    const cat1 = await buildCatalog([bundled, custom], { snapshotPath });
    await cat1.saveSnapshot();

    await new Promise((r) => setTimeout(r, 10));
    await writeSkill(custom.rootDir, "beta", "changed");

    const cat2 = new SkillCatalog({ snapshotPath });
    cat2.registerSource(bundled);
    cat2.registerSource(custom);
    const { reused, rescanned } = await cat2.loadSnapshotAndValidate();
    expect(reused).toEqual(["bundled"]);
    expect(rescanned).toEqual(["custom"]);
    expect(cat2.resolve("beta", {})?.description).toBe("changed");
  });

  it("fails open on a corrupt snapshot (full rescan, no throw)", async () => {
    const snapshotPath = path.join(base, "catalog.json");
    await fsp.writeFile(snapshotPath, "{not json");
    const custom = src("custom");
    await writeSkill(custom.rootDir, "alpha");
    const cat = new SkillCatalog({ snapshotPath });
    cat.registerSource(custom);
    const { reused, rescanned } = await cat.loadSnapshotAndValidate();
    expect(reused).toEqual([]);
    expect(rescanned).toEqual(["custom"]);
    expect(cat.resolve("alpha", {})).not.toBeNull();
  });

  it("a snapshot from a moved root is not trusted", async () => {
    const snapshotPath = path.join(base, "catalog.json");
    const customA = src("custom");
    await writeSkill(customA.rootDir, "alpha");
    const cat1 = await buildCatalog([customA], { snapshotPath });
    await cat1.saveSnapshot();

    const movedRoot = path.join(base, "custom-moved");
    await fsp.rename(customA.rootDir, movedRoot);
    const movedSource: SourceId = { ...customA, rootDir: movedRoot };
    const cat2 = new SkillCatalog({ snapshotPath });
    cat2.registerSource(movedSource);
    const { rescanned } = await cat2.loadSnapshotAndValidate();
    expect(rescanned).toEqual(["custom"]);
    expect(cat2.resolve("alpha", {})).not.toBeNull();
  });
});

describe("guideFor: the tool -> guide index", () => {
  async function writeGuide(rootDir: string, name: string, guides: string[]) {
    const d = path.join(rootDir, name);
    await fsp.mkdir(d, { recursive: true });
    await fsp.writeFile(
      path.join(d, "SKILL.md"),
      `---\nname: ${name}\ndescription: "guide"\nmetadata:\n  {"player-one": {"guides": ${JSON.stringify(guides)}}}\n---\nbody\n`,
    );
  }

  it("finds the skill that declares itself a tool's guide, and none for an unguided tool", async () => {
    const bundled = src("bundled");
    await writeGuide(bundled.rootDir, "panels", ["panels"]);
    await writeSkill(bundled.rootDir, "plain");
    const cat = await buildCatalog([bundled]);
    expect(cat.guideFor("panels")?.name).toBe("panels");
    expect(cat.guideFor("exec")).toBeNull();
  });

  it("takes the strongest guide by precedence, and a body that lost its own name gives none", async () => {
    const bundled = src("bundled");
    const ws = src("workspace", "blake");
    await writeGuide(bundled.rootDir, "panels", ["panels"]);
    await writeGuide(ws.rootDir, "my-panels", ["panels"]);
    // blake's own copy of the shipped guide, without the link, shadows it.
    await writeSkill(ws.rootDir, "panels", "mine");
    const cat = await buildCatalog([bundled, ws]);
    expect(cat.guideFor("panels", {})?.name).toBe("panels");
    expect(cat.guideFor("panels", { agentId: "blake" })?.name).toBe("my-panels");
  });

  it("follows a source that changes", async () => {
    const bundled = src("bundled");
    await writeSkill(bundled.rootDir, "panels");
    const cat = await buildCatalog([bundled]);
    expect(cat.guideFor("panels")).toBeNull();
    await writeGuide(bundled.rootDir, "panels", ["panels"]);
    await cat.refreshSource(bundled.key);
    expect(cat.guideFor("panels")?.name).toBe("panels");
  });
});

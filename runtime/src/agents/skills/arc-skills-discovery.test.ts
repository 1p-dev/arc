/**
 * Arcs are out of preview (Frank, 2026-12-21: "bring arc spaces out of preview
 * now, remove that wording and allow people to setup their own arcs"). From
 * 2026-11-17 until then every Arc skill said it was experimental and none could
 * be found by search. Now no Arc skill says it is experimental, `arc-router` is
 * a searchable universal skill that a search for an arc or for long-running,
 * heavy work across several divisions offers, and the other eleven stay hidden
 * children that load by name: from `arc-router`, a lead's pinned `arc-lead`, or
 * an existing arc's sessions.
 *
 * The real Arc SKILL.md files, copied into a temp bundle at the paths they ship
 * from, go through the real boot sync (its tree walk; the prune and the index
 * fast path are pinned in sync.test.ts), the real search index and the real
 * `skills_load`. `arc-router` moved back into skill-data, or another Arc skill
 * moved into the searchable library, fails here.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePlayerOneBundledContentDir } from "../../canon/bundled-content-dir.js";
import { playerOneConfigHomePath } from "../../canon/paths.js";
import { AGENT_SKILL_ROLES } from "./agent-skill-role.js";
import { resetSkillCatalogForTest } from "./catalog/wiring.js";
import {
  clearWorkspaceSkillScanCache,
  ensureOrchestrationSkills,
  getSearchIndex,
  listSearchableSkills,
  resetSearchIndexForTest,
  searchSkills,
} from "./sync.js";
import { createSkillsLoadTool } from "./tools/load.js";

const ROUTER = "arc-router";
const shipped = resolvePlayerOneBundledContentDir("");
const log = { info: () => {}, warn: () => {} };

/** Briefs from someone asking for an arc, or for the work an arc is for. */
const BRIEFS = [
  "arc",
  "build me an arc",
  "set up an arc",
  "what is an arc",
  "long-running heavy work across several teams",
  "a long-running project with leads, workers and divisions",
];

let home: string;
let bundle: string;
let workspace: string;
const saved: Record<string, string | undefined> = {};

/** Every skill tree the bundle ships, relative to its root. */
function trees(root: string): string[] {
  const roles = readdirSync(join(root, "skills-agent"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `skills-agent/${entry.name}`);
  return ["skills", "skill-data", ...roles];
}

/**
 * Whether a skill name is one of arcs' skills. Arcs keep the `arc-` names (system-knowledge), except `arc-apps`,
 * which is about apps connected to Arc the product: a universal skill search must find (Frank, 26 Nov 2026).
 */
function isArcsSkill(name: string): boolean {
  return name.startsWith("arc-") && name !== "arc-apps";
}

/** Each shipped Arc skill, as the tree it ships in and its name. */
function shippedArcSkills(): Array<{ tree: string; name: string }> {
  return trees(shipped).flatMap((tree) =>
    readdirSync(join(shipped, tree))
      .filter((name) => isArcsSkill(name) && existsSync(join(shipped, tree, name, "SKILL.md")))
      .map((name) => ({ tree, name })),
  );
}

function place(dir: string, name: string, description: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(
    join(dir, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: "${description}"\ntier: deferred\n---\n\n# ${name}\n`,
    "utf8",
  );
}

function arcNames(rows: ReadonlyArray<{ name: string }>): string[] {
  return rows.map((row) => row.name).filter(isArcsSkill);
}

async function load(name: string): Promise<string> {
  const tool = createSkillsLoadTool(
    {
      resolveEffectiveHintedSkills: async () => new Set<string>(),
      readSkillNoteSources: async () => ({ project: null, user: null, shared: null }),
      limitSkillNoteForLoad: (content) => ({
        content,
        truncated: false,
        sourceBytes: content.length,
        loadedBytes: content.length,
        omittedBytes: 0,
        limitBytes: 4096,
      }),
      bundledRoots: () => [],
    },
    workspace,
  );
  return (await tool.execute("call", { skill: name })) as string;
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "arc-skills-discovery-"));
  for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_WORKSPACE_DIR"]) {
    saved[key] = process.env[key];
  }
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  delete process.env.PLAYER_ONE_WORKSPACE_DIR;
  mkdirSync(join(home, ".1p"), { recursive: true });
  workspace = join(home, ".1p", "workspaces", "main");
  mkdirSync(join(workspace, "skills"), { recursive: true });
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();

  bundle = join(home, "bundle");
  for (const { tree, name } of shippedArcSkills()) {
    cpSync(join(shipped, tree, name), join(bundle, tree, name), { recursive: true });
  }
  // The sentinel the sync looks for, and a searchable skill that competes with
  // arc-router for the same briefs, so finding the router is not a lone-row win.
  place(join(bundle, "skills"), "skill-router", "Creating and managing skills.");
  place(
    join(bundle, "skills"),
    "long-work-planning",
    "Planning an arc of long-running work that will outlast one session: something with several parts, managers, workers, divisions, organisation and setup.",
  );
  await ensureOrchestrationSkills(log, [bundle]);
});

afterEach(() => {
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(home, { recursive: true, force: true });
});

describe("Arcs out of preview", () => {
  it("ships arc-router as a searchable universal skill and every other Arc skill as a hidden child", () => {
    const arc = shippedArcSkills();
    expect(arc.map((skill) => skill.name)).toEqual(
      expect.arrayContaining([ROUTER, "arc-setup", "arc-operator-chat", "arc-lead", "arc-worker"]),
    );
    expect(arc.filter((skill) => skill.name === ROUTER)).toEqual([{ tree: "skills", name: ROUTER }]);
    expect(arc.filter((skill) => skill.name !== ROUTER && skill.tree !== "skill-data")).toEqual([]);
  });

  it("has no Arc skill call arcs experimental, pre-release or not for production use", () => {
    for (const { tree, name } of shippedArcSkills()) {
      const text = readFileSync(join(shipped, tree, name, "SKILL.md"), "utf8");
      expect(text, name).not.toMatch(/experimental|pre-release|not (in|for) production use/i);
    }
  });

  it("puts arc-router, and no other Arc skill, in the search index and the catalogue a search's judge reads", async () => {
    expect(arcNames(getSearchIndex())).toEqual([ROUTER]);
    for (const role of [undefined, ...AGENT_SKILL_ROLES]) {
      expect(arcNames(await listSearchableSkills(workspace, role)), String(role)).toEqual([ROUTER]);
    }
  });

  it("offers arc-router to skills_search, for any agent, for an arc or the work one is for, and no other Arc skill", async () => {
    for (const brief of BRIEFS) {
      for (const role of [undefined, ...AGENT_SKILL_ROLES]) {
        const found = await searchSkills(brief, 8, workspace, role);
        expect(arcNames(found), `${brief} (${role})`).toEqual([ROUTER]);
      }
    }
  });

  it("loads each Arc skill by name from where it is installed, with no experimental line", async () => {
    for (const { name } of shippedArcSkills()) {
      const library = name === ROUTER ? "skills" : "skill-data";
      const other = name === ROUTER ? "skill-data" : "skills";
      expect(existsSync(playerOneConfigHomePath(library, name, "SKILL.md")), name).toBe(true);
      expect(existsSync(playerOneConfigHomePath(other, name)), name).toBe(false);
      const out = await load(name);
      expect(out, name).toContain(`# Skill: ${name}`);
      expect(out, name).not.toMatch(/experimental/i);
      expect(out, name).not.toContain("No skill matched");
    }
  });
});

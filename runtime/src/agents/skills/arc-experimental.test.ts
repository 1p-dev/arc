/**
 * Arc is experimental (Frank, 2026-11-17: "not for production use yet, still an
 * experimental feature - and remove it from auto-routing"). No search ever
 * offers an Arc skill, and each still loads by name: the operator's own request
 * for an arc, a lead's pinned `arc-lead` and an existing arc's sessions
 * all name theirs.
 *
 * The real Arc SKILL.md files, copied into a temp bundle at the paths they ship
 * from, go through the real boot sync (its tree walk; the prune and the index
 * fast path are pinned in sync.test.ts), the real search index and the real
 * `skills_load`. An Arc skill moved back into the searchable library fails here.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

const EXPERIMENTAL = "Experimental: arcs are not in production use yet.";
const shipped = resolvePlayerOneBundledContentDir("");
const log = { info: () => {}, warn: () => {} };

/** The briefs an agent would search with on its own, from arc-router's old triggers and Arc's own words. */
const BRIEFS = [
  "arc",
  "build me an arc",
  "set up an arc",
  "plan something with several parts",
  "work that will outlast one session",
  "a long-running project with managers, workers and divisions",
  "organisation planning setup grow",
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
  home = mkdtempSync(join(tmpdir(), "arc-experimental-"));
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
  // The sentinel the sync looks for, and a searchable skill the same briefs do
  // find, so an empty answer means Arc is out of search rather than search broken.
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
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

describe("Arc is experimental", () => {
  it("ships its router and every role skill as hidden children", () => {
    const arc = shippedArcSkills();
    expect(arc.map((skill) => skill.name)).toEqual(
      expect.arrayContaining(["arc-router", "arc-operator-chat", "arc-lead", "arc-worker"]),
    );
    expect(arc.filter((skill) => skill.tree !== "skill-data")).toEqual([]);
  });

  it("is in no row of the search index or the catalogue a search's judge reads", async () => {
    expect(arcNames(getSearchIndex())).toEqual([]);
    for (const role of [undefined, ...AGENT_SKILL_ROLES]) {
      expect(arcNames(await listSearchableSkills(workspace, role)), String(role)).toEqual([]);
    }
  });

  it("is never offered by skills_search, for any agent, whatever the brief", async () => {
    for (const brief of BRIEFS) {
      for (const role of [undefined, ...AGENT_SKILL_ROLES]) {
        const found = await searchSkills(brief, 20, workspace, role);
        expect(
          found.map((skill) => skill.name),
          `${brief} (${role})`,
        ).toContain("long-work-planning");
        expect(arcNames(found), `${brief} (${role})`).toEqual([]);
      }
    }
  });

  it("still loads each skill by name, saying first that it is experimental", async () => {
    for (const { name } of shippedArcSkills()) {
      expect(existsSync(playerOneConfigHomePath("skill-data", name, "SKILL.md")), name).toBe(true);
      expect(existsSync(playerOneConfigHomePath("skills", name)), name).toBe(false);
      const out = await load(name);
      expect(out, name).toContain(`# Skill: ${name}`);
      // The parked arc-review keeps the older line (it is left as it was by the 24 Nov redesign).
      expect(out, name).toContain(name === "arc-review" ? "**Experimental, pre-release:" : `**${EXPERIMENTAL}**`);
      expect(out, name).not.toContain("No skill matched");
    }
  });
});

/**
 * Project skills pass down the project tree (operator ruling 2026-11-03).
 *
 * A sub-project gets the project skills of every level above it. They are
 * found and loaded like its own, never force-loaded or hinted: only the
 * project's own skills-config.json does that. The nearest level wins a name.
 * Nothing passes up or sideways, sandboxed and passthrough contexts get no
 * project skills, and Default Project is never in a tree.
 *
 * Driven through the real consumers (the precedence chain, `searchSkills` and
 * the prompt's visibility build) against the real project store and libraries
 * on disk, in the tree the plan names: G1 › Europe › Acme.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("player-one/plugin-sdk/system-entry", () => ({
  appendSystemEntry: vi.fn(),
}));
import { createProject, setSessionProjectId } from "player-one/plugin-sdk/projects";
import type { PromptConfig } from "../../runtime/src/agents/prompt-config/config.js";
import { resolveSkillWithContext } from "../../runtime/src/agents/skills/resolution.js";
import { searchSkills } from "../../runtime/src/agents/skills/sync.js";
import { resolveSkillVisibility } from "../../runtime/src/agents/skills/visibility-resolve.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { readProjectParentId, writeProjectParent } from "../../runtime/src/projects/ancestry.js";
import { createProjectSkill, setProjectSkillVisibility } from "../../runtime/src/plugin-sdk/projects.js";
import { DEFAULT_PROJECT_ID, PASSTHROUGH_AGENT_ID } from "../../runtime/src/projects/types.js";

let directory: string;
let workspace: string;
let previousStateDir: string | undefined;

function body(name: string, marker: string): string {
  return `---\nname: ${name}\ndescription: ${marker}\ntier: deferred\n---\n\n# ${marker}\n`;
}

async function addSkill(
  projectId: string,
  library: "skills" | "skill-data",
  name: string,
  marker: string,
): Promise<void> {
  await createProjectSkill({ projectId, library, name, files: [{ filePath: "SKILL.md", content: body(name, marker) }] });
}

const PROMPT_CONFIG: PromptConfig = {
  version: 2,
  basePrompt: { mode: "custom" },
  bootstrap: { standard: {}, custom: [] },
  plugin: { jobContext: false, skillPreload: true },
  skills: { forceLoaded: [], hinted: [] },
};

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-skills-inheritance-"));
  workspace = join(directory, "workspace");
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = join(directory, "state");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  rmSync(directory, { recursive: true, force: true });
});

/**
 * G1 › Europe › Acme, a sibling of Acme under Europe and a separate tree, with
 * a chat in each. G1 owns a searchable router and its routed child, a forced
 * and a hinted skill; Europe and G1 both own `pricing`; Acme forces one of its
 * own.
 */
async function holding() {
  const g1 = createProject({ name: "Northwind Holding" });
  const europe = createProject({ name: "Europe", parentId: g1.id });
  const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
  const sibling = createProject({ name: "Beta GmbH", parentId: europe.id });
  const other = createProject({ name: "Other tree" });
  await addSkill(g1.id, "skills", "g1-playbook", "G1 PLAYBOOK");
  await addSkill(g1.id, "skills", "g1-router", "G1 ROUTER loads g1-routed-child by name");
  await addSkill(g1.id, "skill-data", "g1-routed-child", "G1 ROUTED CHILD");
  await addSkill(g1.id, "skills", "g1-forced", "G1 FORCED");
  await addSkill(g1.id, "skills", "g1-hinted", "G1 HINTED");
  await setProjectSkillVisibility({ projectId: g1.id, name: "g1-forced", visibility: "force" });
  await setProjectSkillVisibility({ projectId: g1.id, name: "g1-hinted", visibility: "hint" });
  await addSkill(g1.id, "skills", "pricing", "G1 PRICING");
  await addSkill(europe.id, "skills", "pricing", "EUROPE PRICING");
  await addSkill(europe.id, "skills", "europe-playbook", "EUROPE PLAYBOOK");
  await addSkill(acme.id, "skills", "acme-forced", "ACME FORCED");
  await addSkill(acme.id, "skills", "acme-hinted", "ACME HINTED");
  await setProjectSkillVisibility({ projectId: acme.id, name: "acme-forced", visibility: "force" });
  await setProjectSkillVisibility({ projectId: acme.id, name: "acme-hinted", visibility: "hint" });
  await addSkill(sibling.id, "skills", "sibling-playbook", "SIBLING PLAYBOOK");
  await addSkill(other.id, "skills", "other-playbook", "OTHER PLAYBOOK");
  const chat = (project: { id: string }, label: string) => {
    const sessionKey = `agent:main:aa:inheritance-${label}`;
    setSessionProjectId(sessionKey, project.id);
    return sessionKey;
  };
  return {
    g1,
    europe,
    acme,
    sibling,
    other,
    chats: {
      g1: chat(g1, "g1"),
      europe: chat(europe, "europe"),
      acme: chat(acme, "acme"),
      sibling: chat(sibling, "sibling"),
      other: chat(other, "other"),
    },
  };
}

const load = (name: string, sessionKey: string, extra: { agentId?: string; sandbox?: boolean } = {}) =>
  resolveSkillWithContext(name, { sessionKey, workspaceDir: workspace, agentId: "main", ...extra });

const found = async (query: string, sessionKey: string) =>
  (await searchSkills(query, 20, workspace, undefined, undefined, { sessionKey, workspaceDir: workspace, agentId: "main" }))
    .filter((skill) => skill.isProjectLocal)
    .map((skill) => skill.name);

describe("project skills pass down the tree, searchable and loadable only", () => {
  it("Acme finds and loads the skills of Europe and G1, each from the project that owns it", async () => {
    const { g1, europe, chats } = await holding();

    expect(await load("g1-playbook", chats.acme)).toMatchObject({ source: "project/skills", projectId: g1.id });
    expect((await load("g1-playbook", chats.acme))?.content).toContain("G1 PLAYBOOK");
    expect(await load("europe-playbook", chats.acme)).toMatchObject({ projectId: europe.id });
    expect(await found("playbook", chats.acme)).toEqual(expect.arrayContaining(["g1-playbook", "europe-playbook"]));
  });

  it("the nearest level wins a name, for the body a load returns and for what search shows", async () => {
    const { europe, chats } = await holding();

    expect(await load("pricing", chats.acme)).toMatchObject({ projectId: europe.id });
    expect((await load("pricing", chats.acme))?.content).toContain("EUROPE PRICING");
    const searched = (
      await searchSkills("pricing", 20, workspace, undefined, undefined, {
        sessionKey: chats.acme,
        workspaceDir: workspace,
        agentId: "main",
      })
    ).filter((skill) => skill.name === "pricing");
    expect(searched).toEqual([expect.objectContaining({ projectId: europe.id, description: "EUROPE PRICING" })]);
    // G1's own chat still gets G1's.
    expect((await load("pricing", chats.g1))?.content).toContain("G1 PRICING");
  });

  it("a parent's searchable router routes to its own child by exact name from a grandchild", async () => {
    const { g1, chats } = await holding();

    expect(await load("g1-router", chats.acme)).toMatchObject({ projectId: g1.id, projectLibrary: "skills" });
    expect(await load("g1-routed-child", chats.acme)).toMatchObject({
      source: "project/skill-data",
      projectId: g1.id,
      projectLibrary: "skill-data",
    });
    // A routed child stays exact-name only, a level down as on its own level.
    expect(await found("routed child", chats.acme)).not.toContain("g1-routed-child");
  });

  it("a parent's force-loaded and hinted skills do not enter Acme's prompt; Acme's own config still does", async () => {
    const { chats } = await holding();

    const acme = await resolveSkillVisibility(PROMPT_CONFIG, "main", chats.acme, workspace);
    const forced = acme.forceLoaded.map((skill) => skill.name);
    const hinted = acme.hinted.map((skill) => skill.name);
    expect(forced).toContain("acme-forced");
    expect(acme.forceLoaded.find((skill) => skill.name === "acme-forced")?.content).toContain("ACME FORCED");
    expect(hinted).toContain("acme-hinted");
    expect(forced).not.toContain("g1-forced");
    expect(hinted).not.toContain("g1-forced");
    expect(forced).not.toContain("g1-hinted");
    expect(hinted).not.toContain("g1-hinted");
    // Still there to find and load.
    expect(await load("g1-forced", chats.acme)).not.toBeNull();

    // In G1's own chats the marks apply as they always did.
    const g1 = await resolveSkillVisibility(PROMPT_CONFIG, "main", chats.g1, workspace);
    expect(g1.forceLoaded.map((skill) => skill.name)).toContain("g1-forced");
    expect(g1.hinted.map((skill) => skill.name)).toContain("g1-hinted");
  });

  it("nothing passes up or sideways: a parent, a sibling and another tree see none of Acme's", async () => {
    const { chats } = await holding();

    for (const sessionKey of [chats.g1, chats.europe, chats.sibling, chats.other]) {
      expect(await load("acme-forced", sessionKey)).toBeNull();
    }
    expect(await load("sibling-playbook", chats.acme)).toBeNull();
    expect(await load("other-playbook", chats.acme)).toBeNull();
    expect(await load("g1-playbook", chats.other)).toBeNull();
    // The sibling inherits the same levels Acme does, and only those.
    expect(await load("g1-playbook", chats.sibling)).not.toBeNull();
    expect(await found("playbook", chats.other)).toEqual(["other-playbook"]);
  });

  it("sandboxed and passthrough contexts in a sub-project get no project skills at all", async () => {
    const { chats } = await holding();

    for (const name of ["acme-forced", "g1-playbook", "pricing", "g1-routed-child"]) {
      expect(await load(name, chats.acme, { agentId: "jailed", sandbox: true })).toBeNull();
      expect(await load(name, chats.acme, { agentId: PASSTHROUGH_AGENT_ID })).toBeNull();
    }
  });

  it("Default Project never inherits, even with a parent pointer written straight to its row", async () => {
    const { g1 } = await holding();
    const unfiled = "agent:main:aa:inheritance-unfiled";

    writeProjectParent(getPlayerOneDb(), DEFAULT_PROJECT_ID, g1.id);
    // The pointer is really there: the read path is what keeps Default out.
    expect(readProjectParentId(getPlayerOneDb(), DEFAULT_PROJECT_ID)).toBe(g1.id);

    expect(await load("g1-playbook", unfiled)).toBeNull();
    expect(await found("playbook", unfiled)).toEqual([]);
  });
});

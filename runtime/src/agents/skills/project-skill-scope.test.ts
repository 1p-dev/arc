/**
 * The project skill scope of a context, against the real project store: what
 * each kind of context gets, what a sub-project gets from the levels above it,
 * and that an unreadable project fails open.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  appendProjectSkillOverlayNote,
  createProjectSkill,
  resolveProjectContentRoot,
  resolveProjectSkillLibraryRoot,
  setProjectSkillVisibility,
} from "../../projects/skills-store.js";
import { PASSTHROUGH_AGENT_ID, createProject, setProjectParent, setSessionProjectId } from "../../projects/store.js";
import {
  projectSkillScope,
  readScopeInheritedSkills,
  readScopeNoteOverlay,
  readScopeSearchableSkills,
  readScopeSkillNames,
  readScopeVisibility,
  resolveScopeSkillLibraryDirs,
  type ProjectSkillScope,
} from "./project-skill-scope.js";

let fixtureRoot = "";
let previousStateDir: string | undefined;

beforeEach(async () => {
  fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "project-skill-scope-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = path.join(fixtureRoot, "state");
  setPlayerOneDbPathForTests(path.join(fixtureRoot, "1p.db"));
});

afterEach(async () => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
});

async function addSkill(projectId: string, library: "skills" | "skill-data", name: string): Promise<void> {
  const content = `---\nname: ${name}\ndescription: ${name} body\n---\n\n# ${name}\n`;
  await createProjectSkill({ projectId, library, name, files: [{ filePath: "SKILL.md", content }] });
}

/** Everything a consumer can read from a scope, in one value. */
async function readAll(scope: ProjectSkillScope) {
  return {
    ids: scope.ids,
    key: scope.key,
    searchable: (await readScopeSearchableSkills(scope)).map((skill) => skill.name),
    names: (await readScopeSkillNames(scope)).toSorted(),
    visibility: await readScopeVisibility(scope),
  };
}

const EMPTY = { ids: [], key: undefined, searchable: [], names: [], visibility: { forceLoaded: [], hinted: [] } };

describe("the project skill scope of a context", () => {
  it("has no layers without a session or an explicit project", async () => {
    const scope = projectSkillScope({ workspaceDir: fixtureRoot, agentId: "main" });
    expect(scope.layers).toEqual([]);
    expect(await readAll(scope)).toEqual(EMPTY);
    expect(await readScopeNoteOverlay(scope, "anything")).toBeNull();
  });

  it("is the session's project, one layer keyed by its id, with its libraries and config", async () => {
    const project = createProject({ name: "Scope one" });
    await addSkill(project.id, "skills", "forced-one");
    await addSkill(project.id, "skills", "hinted-one");
    await addSkill(project.id, "skill-data", "routed-one");
    await setProjectSkillVisibility({ projectId: project.id, name: "forced-one", visibility: "force" });
    await setProjectSkillVisibility({ projectId: project.id, name: "hinted-one", visibility: "hint" });
    const sessionKey = "agent:main:aa:project-skill-scope";
    setSessionProjectId(sessionKey, project.id);

    const fromSession = await readAll(projectSkillScope({ sessionKey, agentId: "main" }));
    expect(fromSession).toEqual({
      ids: [project.id],
      key: project.id,
      searchable: ["forced-one", "hinted-one"],
      names: ["forced-one", "hinted-one", "routed-one"],
      visibility: { forceLoaded: ["forced-one"], hinted: ["hinted-one"] },
    });
    // A run that names its project explicitly (Flowdown) gets the same scope.
    expect(await readAll(projectSkillScope({ projectId: project.id }))).toEqual(fromSession);
  });

  it("reads an unreadable or deleted project as an empty layer, never an error", async () => {
    const broken = createProject({ name: "Scope broken" });
    const contentRoot = resolveProjectContentRoot(broken.id);
    await mkdir(contentRoot, { recursive: true });
    await writeFile(path.join(contentRoot, "skills-config.json"), "{ not json");
    await writeFile(resolveProjectSkillLibraryRoot(broken.id, "skills"), "a file where a library belongs");

    for (const projectId of [broken.id, "deleted-project"]) {
      const scope = projectSkillScope({ projectId });
      expect(await readAll(scope)).toEqual({ ...EMPTY, ids: [projectId], key: projectId });
      expect(await scope.layers.at(0)?.config()).toBeNull();
    }
  });

  it("gives a sandboxed context no layers, whatever project it names", async () => {
    const project = createProject({ name: "Scope sandbox" });
    await addSkill(project.id, "skills", "not-for-the-jail");
    const sessionKey = "agent:jailed:aa:project-skill-scope";
    setSessionProjectId(sessionKey, project.id);

    expect(await readAll(projectSkillScope({ sessionKey, agentId: "jailed", sandbox: true }))).toEqual(EMPTY);
    expect(await readAll(projectSkillScope({ projectId: project.id, sandbox: true }))).toEqual(EMPTY);
  });

  it("gives a passthrough context no layers, whatever project it names", async () => {
    const project = createProject({ name: "Scope passthrough" });
    await addSkill(project.id, "skills", "not-for-passthrough");
    const sessionKey = `agent:${PASSTHROUGH_AGENT_ID}:aa:project-skill-scope`;
    setSessionProjectId(sessionKey, project.id);

    expect(await readAll(projectSkillScope({ sessionKey, agentId: PASSTHROUGH_AGENT_ID }))).toEqual(EMPTY);
    expect(await readAll(projectSkillScope({ projectId: project.id, agentId: PASSTHROUGH_AGENT_ID }))).toEqual(EMPTY);
  });
});

/**
 * Operator ruling 2026-11-03: a sub-project gets the project skills of every
 * level above it, searchable and loadable only; the nearest level wins a name;
 * only the project's own config force-loads or hints; nothing passes up or
 * sideways.
 */
describe("a sub-project's scope: the levels above it, nearest first", () => {
  /** G1 › Europe › Acme, a sibling of Acme under Europe, and a separate tree. */
  async function tree() {
    const g1 = createProject({ name: "G1" });
    const europe = createProject({ name: "Europe", parentId: g1.id });
    const acme = createProject({ name: "Acme", parentId: europe.id });
    const sibling = createProject({ name: "Sibling", parentId: europe.id });
    const other = createProject({ name: "Other tree" });
    await addSkill(g1.id, "skills", "g1-forced");
    await addSkill(g1.id, "skills", "g1-hinted");
    await addSkill(g1.id, "skills", "shared-name");
    await addSkill(g1.id, "skill-data", "g1-routed");
    await setProjectSkillVisibility({ projectId: g1.id, name: "g1-forced", visibility: "force" });
    await setProjectSkillVisibility({ projectId: g1.id, name: "g1-hinted", visibility: "hint" });
    await addSkill(europe.id, "skills", "shared-name");
    await addSkill(europe.id, "skills", "europe-only");
    await addSkill(acme.id, "skills", "acme-forced");
    await addSkill(acme.id, "skill-data", "europe-only");
    await setProjectSkillVisibility({ projectId: acme.id, name: "acme-forced", visibility: "force" });
    await addSkill(sibling.id, "skills", "sibling-only");
    await addSkill(other.id, "skills", "other-only");
    return { g1, europe, acme, sibling, other };
  }

  it("orders the layers Acme, Europe, G1 and keys the scope by all three", async () => {
    const { g1, europe, acme } = await tree();
    const scope = projectSkillScope({ projectId: acme.id });
    expect(scope.ids).toEqual([acme.id, europe.id, g1.id]);
    expect(scope.key).toBe(`${acme.id}>${europe.id}>${g1.id}`);
    expect(projectSkillScope({ projectId: g1.id }).ids).toEqual([g1.id]);
  });

  it("finds every level's searchable skills, and the nearest level wins a name in either library", async () => {
    const { g1, europe, acme } = await tree();
    const searchable = await readScopeSearchableSkills(projectSkillScope({ projectId: acme.id }));
    expect(Object.fromEntries(searchable.map((skill) => [skill.name, skill.projectId]))).toEqual({
      "acme-forced": acme.id,
      // Europe's is hidden by Acme's routed child of the same name, the body a load resolves.
      "shared-name": europe.id,
      "g1-forced": g1.id,
      "g1-hinted": g1.id,
    });
    const layerOrder = searchable.map((skill) => [acme.id, europe.id, g1.id].indexOf(skill.projectId));
    expect(layerOrder).toEqual(layerOrder.toSorted((a, b) => a - b));
  });

  it("names every level's skills, searchable and routed, for Flowdown", async () => {
    const { acme } = await tree();
    expect(new Set(await readScopeSkillNames(projectSkillScope({ projectId: acme.id })))).toEqual(
      new Set(["acme-forced", "europe-only", "shared-name", "g1-forced", "g1-hinted", "g1-routed"]),
    );
  });

  it("force-loads and hints only what the project's own config marks", async () => {
    const { g1, acme } = await tree();
    expect(await readScopeVisibility(projectSkillScope({ projectId: acme.id }))).toEqual({
      forceLoaded: ["acme-forced"],
      hinted: [],
    });
    expect(await readScopeVisibility(projectSkillScope({ projectId: g1.id }))).toEqual({
      forceLoaded: ["g1-forced"],
      hinted: ["g1-hinted"],
    });
  });

  it("lists what Acme inherits with its owner, as searchable or routed, and what a nearer level shadows", async () => {
    const { g1, europe, acme } = await tree();
    const inherited = await readScopeInheritedSkills(projectSkillScope({ projectId: acme.id }));
    const row = (name: string, projectId: string) =>
      inherited.find((skill) => skill.name === name && skill.projectId === projectId);
    expect(inherited.map((skill) => skill.projectId)).toEqual([europe.id, europe.id, g1.id, g1.id, g1.id, g1.id]);
    expect(row("g1-forced", g1.id)).toMatchObject({ visibility: "search" });
    expect(row("g1-forced", g1.id)).not.toHaveProperty("shadowedBy");
    expect(row("g1-routed", g1.id)).toMatchObject({ visibility: "routed" });
    expect(row("europe-only", europe.id)).toMatchObject({ shadowedBy: acme.id });
    expect(row("shared-name", europe.id)).not.toHaveProperty("shadowedBy");
    expect(row("shared-name", g1.id)).toMatchObject({ shadowedBy: europe.id });
    expect(await readScopeInheritedSkills(projectSkillScope({ projectId: g1.id }))).toEqual([]);
  });

  it("reads the note overlay of the project itself, never a level above", async () => {
    const { g1, acme } = await tree();
    await appendProjectSkillOverlayNote({
      projectId: g1.id,
      library: "skills",
      name: "a-shared-skill",
      entry: "- G1 NOTE",
    });
    expect(await readScopeNoteOverlay(projectSkillScope({ projectId: g1.id }), "a-shared-skill")).toContain("G1 NOTE");
    expect(await readScopeNoteOverlay(projectSkillScope({ projectId: acme.id }), "a-shared-skill")).toBeNull();
  });

  it("reads no overlay, rather than failing, for a name no project skill can have", async () => {
    const { g1 } = await tree();
    // A workspace skill may be named `Synthesize`; a project skill never is,
    // so there is no overlay to read and the skill's load must not fail on it.
    expect(await readScopeNoteOverlay(projectSkillScope({ projectId: g1.id }), "Synthesize")).toBeNull();
    expect(await readScopeNoteOverlay(projectSkillScope({ projectId: g1.id }), "my_skill")).toBeNull();
    // A protected name is one no project skill can have either.
    expect(await readScopeNoteOverlay(projectSkillScope({ projectId: g1.id }), "nano-boundaries")).toBeNull();
  });

  it("passes nothing up or sideways: a parent, a sibling and another tree see none of Acme's", async () => {
    const { g1, europe, acme, sibling, other } = await tree();
    const names = async (projectId: string) => new Set(await readScopeSkillNames(projectSkillScope({ projectId })));
    for (const projectId of [g1.id, europe.id, sibling.id, other.id]) {
      expect(await names(projectId)).not.toContain("acme-forced");
    }
    expect(await names(sibling.id)).toEqual(
      new Set(["sibling-only", "shared-name", "europe-only", "g1-forced", "g1-hinted", "g1-routed"]),
    );
    expect(await names(other.id)).toEqual(new Set(["other-only"]));
    expect(await names(acme.id)).not.toContain("sibling-only");
    expect(projectSkillScope({ projectId: acme.id }).ids).not.toContain(sibling.id);
  });

  it("follows a move: re-parenting changes the layers and the key", async () => {
    const { g1, acme, other } = await tree();
    const before = projectSkillScope({ projectId: acme.id }).key;
    setProjectParent(acme.id, other.id);
    const after = projectSkillScope({ projectId: acme.id });
    expect(after.ids).toEqual([acme.id, other.id]);
    expect(after.key).not.toBe(before);
    expect(after.ids).not.toContain(g1.id);
  });

  it("gives a sandboxed or passthrough context in a sub-project no layers", async () => {
    const { acme } = await tree();
    const sessionKey = "agent:main:aa:sub-project-jail";
    setSessionProjectId(sessionKey, acme.id);
    expect(await readAll(projectSkillScope({ sessionKey, agentId: "jailed", sandbox: true }))).toEqual(EMPTY);
    expect(await readAll(projectSkillScope({ projectId: acme.id, agentId: PASSTHROUGH_AGENT_ID }))).toEqual(EMPTY);
  });

  it("hands the native builder every level's library root, nearest first", async () => {
    const { g1, europe, acme } = await tree();
    expect(resolveScopeSkillLibraryDirs(projectSkillScope({ projectId: acme.id }))).toEqual(
      [acme.id, europe.id, g1.id].map((projectId) => ({
        projectId,
        dir: resolveProjectSkillLibraryRoot(projectId, "skills"),
      })),
    );
  });
});

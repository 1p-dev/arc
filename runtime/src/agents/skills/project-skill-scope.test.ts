/**
 * The project skill scope of a context, against the real project store: what
 * each kind of context gets, and that an unreadable project fails open.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  createProjectSkill,
  resolveProjectContentRoot,
  resolveProjectSkillLibraryRoot,
  setProjectSkillVisibility,
} from "../../projects/skills-store.js";
import { PASSTHROUGH_AGENT_ID, createProject, setSessionProjectId } from "../../projects/store.js";
import {
  projectSkillScope,
  readScopeNoteOverlay,
  readScopeSearchableSkills,
  readScopeSkillNames,
  readScopeVisibility,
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

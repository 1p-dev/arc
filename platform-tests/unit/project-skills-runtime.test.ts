import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("player-one/plugin-sdk/system-entry", () => ({
  appendSystemEntry: vi.fn(),
}));
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  createProjectSkill,
  setProjectSkillVisibility,
} from "../../runtime/src/plugin-sdk/projects.js";
import { createProject, setSessionProjectId } from "player-one/plugin-sdk/projects";
import { resolveSkillWithContext } from "../../runtime/src/agents/skills/resolution.js";
import { searchSkills } from "../../runtime/src/agents/skills/sync.js";
import { resolveSkillVisibility } from "../../runtime/src/agents/skills/visibility-resolve.js";
import type { PromptConfig } from "../../runtime/src/agents/prompt-config/config.js";

let directory: string;
let previousStateDir: string | undefined;

function body(name: string, marker: string): string {
  return `---\nname: ${name}\ndescription: ${marker}\ntier: deferred\n---\n\n# ${marker}\n`;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-skills-runtime-"));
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

describe("project-aware skill runtime", () => {
  it("isolates projects, shadows workspace skills, and keeps routed skills exact-only", async () => {
    const one = createProject({ name: "Runtime one" });
    const two = createProject({ name: "Runtime two" });
    await createProjectSkill({
      projectId: one.id,
      library: "skills",
      name: "same-name",
      files: [{ filePath: "SKILL.md", content: body("same-name", "PROJECT ONE") }],
    });
    await createProjectSkill({
      projectId: two.id,
      library: "skills",
      name: "same-name",
      files: [{ filePath: "SKILL.md", content: body("same-name", "PROJECT TWO") }],
    });
    await createProjectSkill({
      projectId: one.id,
      library: "skill-data",
      name: "private-route",
      files: [{ filePath: "SKILL.md", content: body("private-route", "ROUTED") }],
    });

    const workspace = join(directory, "workspace");
    mkdirSync(join(workspace, "skills", "same-name"), { recursive: true });
    writeFileSync(join(workspace, "skills", "same-name", "SKILL.md"), body("same-name", "WORKSPACE"));

    const first = await resolveSkillWithContext("same-name", {
      projectId: one.id,
      workspaceDir: workspace,
      agentId: "main",
    });
    const second = await resolveSkillWithContext("same-name", {
      projectId: two.id,
      workspaceDir: workspace,
      agentId: "main",
    });
    expect(first).toMatchObject({ source: "project/skills", projectId: one.id });
    expect(first?.content).toContain("PROJECT ONE");
    expect(second?.content).toContain("PROJECT TWO");

    const routed = await resolveSkillWithContext("private-route", {
      projectId: one.id,
      workspaceDir: workspace,
      agentId: "main",
    });
    expect(routed).toMatchObject({ source: "project/skill-data", projectLibrary: "skill-data" });
    expect((await searchSkills("private route", 20, workspace, undefined, undefined, {
      projectId: one.id,
      workspaceDir: workspace,
      agentId: "main",
    })).some((skill) => skill.name === "private-route")).toBe(false);
    expect((await searchSkills("same name", 20, workspace, undefined, undefined, {
      projectId: one.id,
      workspaceDir: workspace,
      agentId: "main",
    })).find((skill) => skill.name === "same-name")).toMatchObject({
      isProjectLocal: true,
      projectId: one.id,
      description: "PROJECT ONE",
    });
    expect((await searchSkills("one", 20, workspace, undefined, undefined, {
      projectId: one.id,
      workspaceDir: workspace,
      agentId: "main",
    })).map((skill) => skill.name)).toContain("same-name");
    expect((await searchSkills("two", 20, workspace, undefined, undefined, {
      projectId: one.id,
      workspaceDir: workspace,
      agentId: "main",
    })).map((skill) => skill.name)).not.toContain("same-name");

    expect((await resolveSkillWithContext("same-name", {
      projectId: one.id,
      workspaceDir: workspace,
      agentId: "passthrough",
    }))?.content).toContain("WORKSPACE");
    expect((await resolveSkillWithContext("same-name", {
      projectId: one.id,
      workspaceDir: workspace,
      agentId: "sandbox",
      sandbox: true,
    }))?.content).toContain("WORKSPACE");
  });

  it("merges project force and hint config while resolving the project body", async () => {
    const project = createProject({ name: "Visibility" });
    const sessionKey = "agent:main:aa:project-visibility";
    setSessionProjectId(sessionKey, project.id);
    for (const [name, marker] of [["forced-project", "FORCED"], ["hinted-project", "HINTED"]] as const) {
      await createProjectSkill({
        projectId: project.id,
        library: "skills",
        name,
        files: [{ filePath: "SKILL.md", content: body(name, marker) }],
      });
    }
    await setProjectSkillVisibility({ projectId: project.id, name: "forced-project", visibility: "force" });
    await setProjectSkillVisibility({ projectId: project.id, name: "hinted-project", visibility: "hint" });
    const config: PromptConfig = {
      version: 2,
      basePrompt: { mode: "custom" },
      bootstrap: { standard: {}, custom: [] },
      plugin: { jobContext: false, skillPreload: true },
      skills: { forceLoaded: [], hinted: [] },
    };
    const resolved = await resolveSkillVisibility(config, "main", sessionKey, join(directory, "workspace"));
    expect(resolved.forceLoaded.find((skill) => skill.name === "forced-project")?.content)
      .toContain("FORCED");
    expect(resolved.hinted).toContainEqual(expect.objectContaining({ name: "hinted-project" }));
  });

});

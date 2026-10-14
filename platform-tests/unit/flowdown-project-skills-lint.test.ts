import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("player-one/plugin-sdk/system-entry", () => ({
  appendSystemEntry: vi.fn(),
}));

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createProject,
  createProjectSkill,
  setSessionProjectId,
} from "player-one/plugin-sdk/projects";
import {
  createFlowdownLintTool,
  handleFlowdownLint,
} from "../../runtime/src/agents/tools/flowdown/flowdown-lint.js";

interface LintReport {
  pass1: { results: Array<{ rule: string; status: string }> };
}

let directory: string;
let workspace: string;
let flowFile: string;
let previousStateDir: string | undefined;

function skillBody(name: string): string {
  return `---\nname: ${name}\ndescription: Project-local lint fixture.\ntier: deferred\n---\n\n# ${name}\n`;
}

function flowSource(skillName: string): string {
  return `# Flow: project-skill-lint

> Exercises one project-local skill.

## Trigger
Manual run.

## Requires
- \`skill:${skillName}\` - project-local capability.

## Steps

### Use project skill
- **RUN SKILL:** \`${skillName}\`
- **RETURN**

## On Flow Error
Record the error and **STOP**.
`;
}

function r2Status(report: LintReport): string | undefined {
  return report.pass1.results.find((result) => result.rule === "R2")?.status;
}

async function lintWithTool(
  tool: ReturnType<typeof createFlowdownLintTool>,
  skillName: string,
): Promise<LintReport> {
  writeFileSync(flowFile, flowSource(skillName));
  const result = await tool.execute("lint", { path: flowFile });
  return JSON.parse(result.content[0].text) as LintReport;
}

async function lintWithGateway(projectId: string, skillName: string): Promise<LintReport> {
  writeFileSync(flowFile, flowSource(skillName));
  let response: { ok: boolean; payload: unknown } | undefined;
  await handleFlowdownLint({
    params: { path: flowFile, projectId },
    respond: (ok: boolean, payload: unknown) => {
      response = { ok, payload };
    },
  });
  expect(response?.ok).toBe(true);
  return response?.payload as LintReport;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "flowdown-project-skills-"));
  workspace = join(directory, "workspace");
  flowFile = join(workspace, "flows", "project-skill-lint", "FLOW.md");
  mkdirSync(join(workspace, "flows", "project-skill-lint"), { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = join(directory, "state");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "plugin.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  rmSync(directory, { recursive: true, force: true });
});
describe("project-aware Flowdown skill linting", () => {
  it("uses the calling session's live project and recognises both project skill libraries", async () => {
    const projectOne = createProject({ name: "Flowdown project one" });
    const projectTwo = createProject({ name: "Flowdown project two" });
    const sessionKey = "agent:main:aa:flowdown-project-lint";
    const searchableName = "flowdown-searchable-4d11";
    const routedName = "flowdown-routed-4d11";
    const otherProjectName = "flowdown-other-project-4d11";

    await createProjectSkill({
      projectId: projectOne.id,
      library: "skills",
      name: searchableName,
      files: [{ filePath: "SKILL.md", content: skillBody(searchableName) }],
    });
    await createProjectSkill({
      projectId: projectOne.id,
      library: "skill-data",
      name: routedName,
      files: [{ filePath: "SKILL.md", content: skillBody(routedName) }],
    });
    await createProjectSkill({
      projectId: projectTwo.id,
      library: "skills",
      name: otherProjectName,
      files: [{ filePath: "SKILL.md", content: skillBody(otherProjectName) }],
    });

    setSessionProjectId(sessionKey, projectOne.id);
    const tool = createFlowdownLintTool(workspace, "main", sessionKey);
    expect(r2Status(await lintWithTool(tool, searchableName))).toBe("pass");
    expect(r2Status(await lintWithTool(tool, routedName))).toBe("pass");
    expect(r2Status(await lintWithTool(tool, otherProjectName))).toBe("warning");

    setSessionProjectId(sessionKey, projectTwo.id);
    expect(r2Status(await lintWithTool(tool, otherProjectName))).toBe("pass");
    expect(r2Status(await lintWithTool(tool, searchableName))).toBe("warning");
  });

  it("uses the explicit UI project without exposing another project's skills", async () => {
    const projectOne = createProject({ name: "Gateway project one" });
    const projectTwo = createProject({ name: "Gateway project two" });
    const skillName = "flowdown-gateway-project-two-923a";
    await createProjectSkill({
      projectId: projectTwo.id,
      library: "skills",
      name: skillName,
      files: [{ filePath: "SKILL.md", content: skillBody(skillName) }],
    });

    expect(r2Status(await lintWithGateway(projectTwo.id, skillName))).toBe("pass");
    expect(r2Status(await lintWithGateway(projectOne.id, skillName))).toBe("warning");
  });
});

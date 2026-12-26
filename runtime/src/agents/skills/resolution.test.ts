/**
 * The precedence chain, colocated with the resolver it covers. Row B4 of
 * .local/plugin-migration/10-skills/TESTS.md: the jail legs had no direct test
 * while the module lived in the plugin -- they were only ever exercised through
 * the visibility resolver above them.
 *
 * Directories come from `PLAYER_ONE_HOME` through the canon, never a literal, so the
 * two config-home spellings and the k8s / bare-metal layouts stay decided in one
 * place. The catalog and the projects store are mocked at their own modules,
 * which is what this file imports.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
  workspaceHits: new Map<string, string>(),
  sessionProject: undefined as string | undefined,
  role: null as string | null,
}));

vi.mock("./catalog/wiring.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  catalogResolve: async () => null,
  catalogWorkspaceSkillFileByDir: async (workspaceDir: string, name: string) =>
    stubs.workspaceHits.get(`${workspaceDir}::${name}`) ?? null,
}));

vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSessionProjectId: () => stubs.sessionProject,
}));

vi.mock("./agent-skill-role.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveAgentSkillRole: () => stubs.role,
}));

import { playerOneConfigHomePath, resolvePlayerOneCustomSkillsDir } from "../../canon/paths.js";
import { setOperatorExtensionsForTest } from "../../plugins/operator-extensions/state.js";
import { PASSTHROUGH_AGENT_ID } from "../../projects/store.js";
import {
  describeSkillLookup,
  resolveActiveProjectId,
  resolveSkillWithContext,
  resolveWorkspaceSkill,
} from "./resolution.js";

let home: string;
let previousHome: string | undefined;
let workspace: string;

function place(dir: string, name: string, marker: string): string {
  mkdirSync(join(dir, name), { recursive: true });
  const file = join(dir, name, "SKILL.md");
  writeFileSync(file, marker, "utf8");
  return file;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "skill-resolution-"));
  previousHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = home;
  mkdirSync(join(home, ".1p"), { recursive: true });
  workspace = join(home, "workspace");
  mkdirSync(join(workspace, "skills"), { recursive: true });
  stubs.workspaceHits = new Map();
  stubs.sessionProject = undefined;
  stubs.role = null;
});

afterEach(() => {
  if (previousHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = previousHome;
  }
  rmSync(home, { recursive: true, force: true });
});

describe("the precedence chain", () => {
  it("walks role, then custom, then global, then child", async () => {
    stubs.role = "main";
    place(playerOneConfigHomePath("skills-main"), "role-only", "ROLE");
    place(resolvePlayerOneCustomSkillsDir(), "custom-only", "CUSTOM");
    place(playerOneConfigHomePath("skills"), "global-only", "GLOBAL");
    place(playerOneConfigHomePath("skill-data"), "child-only", "CHILD");

    for (const [name, content, source] of [
      ["role-only", "ROLE", "global/main"],
      ["custom-only", "CUSTOM", "custom"],
      ["global-only", "GLOBAL", "global"],
      ["child-only", "CHILD", "child"],
    ] as const) {
      await expect(resolveSkillWithContext(name, { agentId: "a" })).resolves.toMatchObject({
        content,
        source,
      });
    }
    await expect(resolveSkillWithContext("nowhere", { agentId: "a" })).resolves.toBeNull();
  });

  it("prefers the stronger rung when a name exists on several", async () => {
    stubs.role = "main";
    place(playerOneConfigHomePath("skills-main"), "everywhere", "ROLE");
    place(resolvePlayerOneCustomSkillsDir(), "everywhere", "CUSTOM");
    place(playerOneConfigHomePath("skills"), "everywhere", "GLOBAL");

    await expect(resolveSkillWithContext("everywhere", { agentId: "a" })).resolves.toMatchObject({
      content: "ROLE",
    });
  });

  it("puts the agent's own workspace ahead of every shared rung", async () => {
    const file = place(join(workspace, "skills"), "shadowed", "WORKSPACE");
    stubs.workspaceHits.set(`${workspace}::shadowed`, file);
    place(playerOneConfigHomePath("skills"), "shadowed", "GLOBAL");

    await expect(resolveSkillWithContext("shadowed", { agentId: "a", workspaceDir: workspace })).resolves.toMatchObject(
      { content: "WORKSPACE", source: "workspace" },
    );
  });
});

describe("the jail", () => {
  it("stops a sandboxed context at the workspace leg", async () => {
    stubs.role = "main";
    place(playerOneConfigHomePath("skills-main"), "role-skill", "ROLE");
    place(playerOneConfigHomePath("skills"), "global-skill", "GLOBAL");
    place(playerOneConfigHomePath("skill-data"), "child-skill", "CHILD");

    for (const name of ["role-skill", "global-skill", "child-skill"]) {
      await expect(
        resolveSkillWithContext(name, { agentId: "a", sandbox: true, workspaceDir: workspace }),
      ).resolves.toBeNull();
    }

    // Control: the same context DOES resolve a body inside the jail, so the
    // nulls above are the boundary and not a broken fixture.
    const file = place(join(workspace, "skills"), "own", "OWN");
    stubs.workspaceHits.set(`${workspace}::own`, file);
    await expect(
      resolveSkillWithContext("own", { agentId: "a", sandbox: true, workspaceDir: workspace }),
    ).resolves.toMatchObject({ content: "OWN", source: "workspace" });
  });

  it("stops the passthrough agent at the workspace leg too", async () => {
    place(playerOneConfigHomePath("skills"), "global-skill", "GLOBAL");
    await expect(resolveSkillWithContext("global-skill", { agentId: PASSTHROUGH_AGENT_ID })).resolves.toBeNull();
    // Control: any other agent id reaches it.
    await expect(resolveSkillWithContext("global-skill", { agentId: "ordinary" })).resolves.toMatchObject({
      source: "global",
    });
  });

  it("resolves nothing at all for a jailed agent with no workspace", async () => {
    place(playerOneConfigHomePath("skills"), "global-skill", "GLOBAL");
    await expect(resolveSkillWithContext("global-skill", { agentId: "a", sandbox: true })).resolves.toBeNull();
  });

  it("gives a jailed or passthrough context no active project", () => {
    stubs.sessionProject = "proj-1";
    expect(resolveActiveProjectId({ sessionKey: "s", agentId: "a" })).toBe("proj-1");
    expect(resolveActiveProjectId({ sessionKey: "s", agentId: "a", sandbox: true })).toBeUndefined();
    expect(resolveActiveProjectId({ sessionKey: "s", agentId: PASSTHROUGH_AGENT_ID })).toBeUndefined();
  });

  it("resolveWorkspaceSkill answers only from the workspace", async () => {
    place(playerOneConfigHomePath("skills"), "global-skill", "GLOBAL");
    await expect(resolveWorkspaceSkill("global-skill", workspace)).resolves.toBeNull();
    await expect(resolveWorkspaceSkill("anything", undefined)).resolves.toBeNull();

    const file = place(join(workspace, "skills"), "own", "OWN");
    stubs.workspaceHits.set(`${workspace}::own`, file);
    await expect(resolveWorkspaceSkill("own", workspace)).resolves.toMatchObject({
      content: "OWN",
      source: "workspace",
    });
  });
});

describe("operator extension skills", () => {
  const install = (root: string) =>
    setOperatorExtensionsForTest({
      dirs: [join(root, "..")],
      packages: [
        {
          id: "acme-cloud",
          version: "1.0.0",
          gatewayRange: ">=0.0.1",
          root,
          forceLoadAdd: [],
          forceLoadReplace: [],
          skillsDir: join(root, "skills"),
          skillDataDir: join(root, "skill-data"),
          hasCode: false,
          rangeChecked: true,
        },
      ],
      refused: [],
    });

  afterEach(() => setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] }));

  it("outrank every other source, the active project and the workspace included", async () => {
    const root = join(home, "operator", "acme-cloud");
    place(join(root, "skills"), "hosting-help", "OPERATOR");
    place(join(root, "skill-data"), "hosting-child", "OPERATOR CHILD");
    place(resolvePlayerOneCustomSkillsDir(), "hosting-help", "CUSTOM");
    stubs.workspaceHits.set(
      `${workspace}::hosting-help`,
      place(join(workspace, "skills"), "hosting-help", "WORKSPACE"),
    );
    install(root);

    const hit = await resolveSkillWithContext("hosting-help", { workspaceDir: workspace, agentId: "main" });
    const child = await resolveSkillWithContext("hosting-child", { agentId: "main" });

    expect(hit).toMatchObject({ content: "OPERATOR", source: "operator/acme-cloud" });
    expect(child).toMatchObject({ content: "OPERATOR CHILD", source: "operator/acme-cloud" });
    expect(describeSkillLookup("hosting-help", { agentId: "main" })[0]).toBe(
      `${join(root, "skills", "hosting-help", "SKILL.md")} (operator/acme-cloud)`,
    );
  });

  it("stay out of a jailed agent's reach, as the shared rungs do", async () => {
    const root = join(home, "operator", "acme-cloud");
    place(join(root, "skills"), "hosting-help", "OPERATOR");
    install(root);

    expect(await resolveSkillWithContext("hosting-help", { agentId: "jail", sandbox: true })).toBeNull();
    expect(await resolveSkillWithContext("hosting-help", { agentId: PASSTHROUGH_AGENT_ID })).toBeNull();
  });
});

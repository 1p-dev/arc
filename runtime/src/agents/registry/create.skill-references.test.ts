/**
 * agent_create persists only skill names that resolve (#899).
 *
 * Before this, a domain with no specialised job-worker skill was still given
 * `job-worker-<domain>` in its `skills` and `preloadSkills`, and a name the
 * caller handed in was written unchecked. Every name is now put to the runtime's
 * load-time resolver first: the defaults fall back to the base `job-worker`,
 * and a caller's name that resolves nowhere is refused before anything exists.
 *
 * Real: the resolver and its skill trees (fixtures under a temporary config
 * home), the profile and plugin-state writers (a temporary state dir). Stubbed:
 * the config write (captured, so the registration entry can be read), the
 * workspace bootstrap and the database-backed side effects, none of which
 * decide a skill name.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneManagedSkillsDir } from "../../canon/paths.js";
import { captureEnv } from "../../test-utils/env.js";

const configWrites = vi.hoisted(() => ({
  entries: [] as Array<Record<string, unknown>>,
  mutateConfigFile: vi.fn(),
}));

vi.mock("../../config/mutate.js", () => ({
  composeAgentsIntoConfig: (config: Record<string, unknown>) => config,
  mutateConfigFile: configWrites.mutateConfigFile,
  SKIP_WRITE: Symbol.for("create.skill-references.skip"),
}));
vi.mock("./agent-workspace-bootstrap.js", () => ({
  bootstrapAgentWorkspace: vi.fn(async () => ({ filesWritten: [] })),
}));
vi.mock("./provision.js", () => ({ WORKER_PLUGIN_TOOLS: [] }));
vi.mock("../sandbox/ownership.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setAgentOwner: vi.fn(async () => {}),
}));
vi.mock("../../workspaces/manager.js", () => ({
  workspaceFindByLocalPath: vi.fn(async () => null),
  ensureNamedWorkspaceForLocalPath: vi.fn(async () => ({ id: "ws-test", isDefault: true })),
}));
// The agent's name goes on its contact card; this file is about skills.
vi.mock("../../flowdown/runtime/agent-card.js", () => ({ ensureAgentCard: vi.fn() }));
vi.mock("../../player-one-db/orchestration-store.js", () => ({
  getOrchestrationDb: () => ({ prepare: () => ({ run: vi.fn() }) }),
}));
vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteLinksForEntity: vi.fn(),
  resolveCreationProjectIds: () => [],
}));
vi.mock("../../projects/entity-links.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureProjectEntityLinked: vi.fn(),
}));
vi.mock("../tools/policy/sandbox-agent-tools.js", () => ({ resolveSandboxAgentTools: () => ({}) }));

const { createAgentCreateTool } = await import("./create.js");
const { listPackSkillSlugs } = await import("../forge/apply-pack.js");

const envKeys = [
  "HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_CONFIG_DIR",
  "PLAYER_ONE_AGENT_FILES",
];

let envSnapshot: ReturnType<typeof captureEnv>;
let root: string;
let stateDir: string;

function writeSkill(dir: string, name: string): void {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}.\n---\n\nBody.\n`);
}

function json(result: unknown): Record<string, unknown> {
  const text = (result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

function registered(agentId: string): Record<string, unknown> | undefined {
  return configWrites.entries.find((entry) => entry.id === agentId);
}

function profile(agentId: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, "agents", agentId, "profile.json"), "utf8"));
  } catch {
    return null;
  }
}

function statePreload(): Record<string, string[]> {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, "plugin-state.json"), "utf8")).preloadSkills ?? {};
  } catch {
    return {};
  }
}

beforeEach(() => {
  envSnapshot = captureEnv(envKeys);
  for (const key of envKeys) {
    delete process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "create-skill-references-"));
  stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.HOME = path.join(root, "home");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, `${JSON.stringify({ agents: { list: [] } })}\n`);
  // The managed tree as skills-sync leaves it: the base contract and the one
  // specialised variant this fixture ships.
  const managed = resolvePlayerOneManagedSkillsDir();
  writeSkill(managed, "job-worker");
  writeSkill(managed, "job-worker-code");
  writeSkill(managed, "web-tools");

  configWrites.entries = [];
  configWrites.mutateConfigFile.mockReset();
  configWrites.mutateConfigFile.mockImplementation(async (mutator: (config: Record<string, any>) => unknown) => {
    const config: Record<string, any> = { agents: { list: [...configWrites.entries] } };
    const result = await mutator(config);
    configWrites.entries = config.agents.list;
    return result;
  });
});

afterEach(() => {
  envSnapshot.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("agent_create's default skills", () => {
  it("gives a domain with no specialised job-worker the base skill, never an invented name", async () => {
    const result = json(
      await createAgentCreateTool().execute("call", { agentId: "analyst", name: "Ada", domain: "analytics" }),
    );

    expect(result).toMatchObject({ created: true, skills: ["job-worker"] });
    expect(registered("analyst")?.skills).toEqual(["job-worker"]);
    expect(profile("analyst")?.preloadSkills).toEqual(["job-worker"]);
    expect(statePreload().analyst).toEqual(["job-worker"]);
  });

  it("keeps the specialised variant for a domain that ships one", async () => {
    const result = json(
      await createAgentCreateTool().execute("call", { agentId: "coder", name: "Cy", domain: "code" }),
    );

    expect(result).toMatchObject({ created: true, skills: ["job-worker", "job-worker-code"] });
    expect(profile("coder")?.preloadSkills).toEqual(["job-worker-code"]);
  });
});

describe("agent_create with skill names from the caller", () => {
  it("refuses a skills name that resolves nowhere, and writes nothing", async () => {
    const result = json(
      await createAgentCreateTool().execute("call", {
        agentId: "debugger-two",
        name: "Dee",
        domain: "debugging",
        skills: ["job-worker", "skill-catalogue-worker"],
      }),
    );

    expect(result).toMatchObject({ error: "unresolved_skills", unresolved: ["skill-catalogue-worker"] });
    expect(String(result.message)).toContain("skill-catalogue-worker");
    expect(configWrites.mutateConfigFile).not.toHaveBeenCalled();
    expect(profile("debugger-two")).toBeNull();
    expect(statePreload()).toEqual({});
  });

  it("refuses a preloadSkills name that resolves nowhere", async () => {
    const result = json(
      await createAgentCreateTool().execute("call", {
        agentId: "marketer",
        name: "Mo",
        domain: "marketing",
        preloadSkills: ["job-worker-marketing"],
      }),
    );

    expect(result).toMatchObject({ error: "unresolved_skills", unresolved: ["job-worker-marketing"] });
    expect(configWrites.mutateConfigFile).not.toHaveBeenCalled();
  });

  it("accepts names that resolve, as given", async () => {
    const result = json(
      await createAgentCreateTool().execute("call", {
        agentId: "scout",
        name: "Sam",
        domain: "research",
        skills: ["job-worker", "web-tools"],
        preloadSkills: ["web-tools"],
      }),
    );

    expect(result).toMatchObject({ created: true, skills: ["job-worker", "web-tools"] });
    expect(profile("scout")?.preloadSkills).toEqual(["web-tools"]);
  });

  it("accepts the skills the forge installs once the agent exists", async () => {
    const pack = path.join(root, "pack", "skills");
    writeSkill(pack, "travel-core");
    fs.mkdirSync(path.join(pack, "not-a-skill"), { recursive: true });
    const pendingSkills = await listPackSkillSlugs(pack);
    expect(pendingSkills).toEqual(["travel-core"]);

    const result = json(
      await createAgentCreateTool({ pendingSkills }).execute("call", {
        agentId: "voyager",
        name: "Vi",
        domain: "travel",
        skills: ["travel-core"],
      }),
    );

    expect(result).toMatchObject({ created: true, skills: ["travel-core"] });
    // The forge's pack does not make a job-worker variant out of its domain.
    expect(profile("voyager")?.preloadSkills).toEqual(["job-worker"]);
  });
});

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const configWrite = vi.hoisted(() => ({
  mutateConfigFile: vi.fn(),
  fault: undefined as unknown,
  skip: Symbol.for("agent-create-config-transaction.skip"),
}));

vi.mock("easy/plugin-sdk/easy-config", () => ({
  composeAgentsIntoConfig: (config: Record<string, unknown>) => config,
  mutateConfigFile: configWrite.mutateConfigFile,
  SKIP_WRITE: configWrite.skip,
}));
// The consumer imports the seam now (chunk 11 moved the module to the
// gateway), so mocking the old plugin path would be INERT.
vi.mock("easy/plugin-sdk/easy-agent-provisioning", () => ({
  bootstrapAgentWorkspace: vi.fn(async () => ({ filesWritten: [] })),
}));
vi.mock("../../easyclaw/src/agents/registry/provision.js", () => ({
  avatarAssetsDir: () => "/does-not-exist",
  WORKER_PLUGIN_TOOLS: [],
}));
vi.mock("easy/plugin-sdk/easy-agents", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  persistAgentProfile: vi.fn(async () => {}),
  persistPreloadSkills: vi.fn(async () => {}),
  setAgentOwner: vi.fn(async () => {}),
}));
vi.mock("../../easyclaw/src/workspaces/manager.js", () => ({
  workspaceFindByLocalPath: vi.fn(async () => null),
  ensureNamedWorkspaceForLocalPath: vi.fn(async () => ({ id: "ws-test", isDefault: true })),
}));
vi.mock("easy/plugin-sdk/easy-orchestration-db", () => ({
  getDb: () => ({ prepare: () => ({ run: vi.fn() }) }),
}));
vi.mock("easy/plugin-sdk/projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("easy/plugin-sdk/projects")>()),
  deleteLinksForEntity: vi.fn(),
  resolveCreationProjectIds: () => [],
}));
vi.mock("easy/plugin-sdk/easy-projects-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("easy/plugin-sdk/easy-projects-scope")>()),
  ensureProjectEntityLinked: vi.fn(),
}));
vi.mock("easy/plugin-sdk/tool-policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("easy/plugin-sdk/tool-policy")>()),
  resolveTools: () => ({ profile: "minimal" }),
}));
vi.mock("../../plugin/src/agent-delete-core.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugin/src/agent-delete-core.js")>()),
  teardownAgentRegistration: vi.fn(async () => ({ steps: [], registrationRemoved: false })),
}));

let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};

function configPath() {
  return path.join(stateDir, "openclaw.json");
}

function tombstonePath(agentId: string) {
  return path.join(stateDir, "agents", agentId, ".deleted");
}

function agentFilePath(agentId: string) {
  return path.join(stateDir, "agents", agentId, "agent.json");
}

function seedTombstone(agentId: string, bytes = "deleted-before-create\n") {
  const tombstone = tombstonePath(agentId);
  fs.mkdirSync(path.dirname(tombstone), { recursive: true });
  fs.writeFileSync(tombstone, bytes);
  return { tombstone, bytes: fs.readFileSync(tombstone) };
}

function parse(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0]!.text);
}

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-create-config-transaction-"));
  for (const key of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "OPENCLAW_AGENT_FILES"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_AGENT_FILES = "only";
  delete process.env.OPENCLAW_CONFIG_PATH;
});

beforeEach(() => {
  fs.writeFileSync(configPath(), `${JSON.stringify({ agents: { list: [] } })}\n`);
  configWrite.fault = undefined;
  configWrite.mutateConfigFile.mockReset();
  configWrite.mutateConfigFile.mockImplementation(async (mutator, options = {}) => {
    const config = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    const result = await mutator(config);
    if (configWrite.fault) throw configWrite.fault;
    for (const agentId of options.agentFileReviveIds ?? []) {
      const entry = config.agents?.list?.find((agent: { id?: string }) => agent.id === agentId);
      if (!entry) continue;
      fs.rmSync(tombstonePath(agentId), { force: true });
      fs.mkdirSync(path.dirname(agentFilePath(agentId)), { recursive: true });
      fs.writeFileSync(
        agentFilePath(agentId),
        `${JSON.stringify({ schemaVersion: 1, agent: entry }, null, 2)}\n`,
      );
    }
    return result;
  });
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("plugin agent_create config transaction", () => {
  it("keeps an existing deletion tombstone byte-exact when the central write conflicts", async () => {
    const id = "revive-conflict";
    const tombstone = seedTombstone(id);
    configWrite.fault = Object.assign(new Error("reload and retry"), {
      code: "CONFIG_WRITE_CONFLICT",
      persisted: false,
    });
    const { createAgentCreateTool } = await import("../../plugin/src/tools/agent-create.js");

    const result = parse(
      await createAgentCreateTool().execute("call", {
        agentId: id,
        name: "Revive Conflict",
        domain: "general",
      }),
    );

    expect(result).toMatchObject({ error: "agent_create_failed" });
    expect(fs.readFileSync(tombstone.tombstone)).toEqual(tombstone.bytes);
    expect(fs.existsSync(agentFilePath(id))).toBe(false);
  });

  it("revives a tombstoned id only through the successful central write intent", async () => {
    const id = "revive-success";
    const tombstone = seedTombstone(id);
    const { createAgentCreateTool } = await import("../../plugin/src/tools/agent-create.js");

    const result = parse(
      await createAgentCreateTool().execute("call", {
        agentId: id,
        name: "Revive Success",
        domain: "general",
      }),
    );

    expect(result).toMatchObject({ created: true, agentId: id });
    expect(configWrite.mutateConfigFile).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ agentFileReviveIds: [id] }),
    );
    expect(fs.existsSync(tombstone.tombstone)).toBe(false);
    expect(JSON.parse(fs.readFileSync(agentFilePath(id), "utf8"))).toMatchObject({
      agent: { id, name: "Revive Success" },
    });
  });
});

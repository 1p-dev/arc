import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureAgentCard } from "../../runtime/src/flowdown/runtime/agent-card.js";

const configWrite = vi.hoisted(() => ({
  mutateConfigFile: vi.fn(),
  fault: undefined as unknown,
  skip: Symbol.for("agent-create-config-transaction.skip"),
}));

vi.mock("../../runtime/src/config/mutate.js", () => ({
  composeAgentsIntoConfig: (config: Record<string, unknown>) => config,
  mutateConfigFile: configWrite.mutateConfigFile,
  SKIP_WRITE: configWrite.skip,
}));
// The consumer imports the seam now (chunk 11 moved the module to the
// runtime), so mocking the old plugin path would be INERT.
vi.mock("../../runtime/src/agents/registry/agent-workspace-bootstrap.js", () => ({
  bootstrapAgentWorkspace: vi.fn(async () => ({ filesWritten: [] })),
}));
vi.mock("../../runtime/src/agents/registry/provision.js", () => ({
  avatarAssetsDir: () => "/does-not-exist",
  WORKER_PLUGIN_TOOLS: [],
}));
// `player-one-agents` was one seam over three runtime modules; the doubles follow
// the code to each of them.
vi.mock("../../runtime/src/agents/agent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  writeAgentProfile: vi.fn(async () => {}),
}));
vi.mock("../../runtime/src/agents/registry/preload-skills.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  persistPreloadSkills: vi.fn(async () => {}),
}));
vi.mock("../../runtime/src/agents/sandbox/ownership.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setAgentOwner: vi.fn(async () => {}),
}));
vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceFindByLocalPath: vi.fn(async () => null),
  ensureNamedWorkspaceForLocalPath: vi.fn(async () => ({ id: "ws-test", isDefault: true })),
}));
// The agent's name goes on its contact card, which this file's stand-in store
// cannot hold; the card has its own tests (flowdown/runtime/agent-card.test.ts).
vi.mock("../../runtime/src/flowdown/runtime/agent-card.js", () => ({
  ensureAgentCard: vi.fn(),
  renameAgentCard: vi.fn(),
  deleteAgentCard: vi.fn(() => false),
}));
vi.mock("../../runtime/src/player-one-db/orchestration-store.js", () => ({
  getOrchestrationDb: () => ({ prepare: () => ({ run: vi.fn() }) }),
}));
vi.mock("../../runtime/src/projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/projects/store.js")>()),
  deleteLinksForEntity: vi.fn(),
  resolveCreationProjectIds: () => [],
}));
vi.mock("../../runtime/src/projects/entity-links.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/projects/entity-links.js")>()),
  ensureProjectEntityLinked: vi.fn(),
}));
vi.mock("../../runtime/src/agents/tools/policy/agent-groups.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/policy/agent-groups.js")>()),
  resolveTools: () => ({ profile: "minimal" }),
}));
vi.mock("../../runtime/src/agents/registry/delete.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/registry/delete.js")>()),
  teardownAgentRegistration: vi.fn(async () => ({ steps: [], registrationRemoved: false })),
}));

let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};

function configPath() {
  return path.join(stateDir, "1p.json");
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
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  delete process.env.PLAYER_ONE_CONFIG_PATH;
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
    const { createAgentCreateTool } = await import("../../runtime/src/agents/registry/create.js");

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
    const { createAgentCreateTool } = await import("../../runtime/src/agents/registry/create.js");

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
    const written = JSON.parse(fs.readFileSync(agentFilePath(id), "utf8")) as { agent: Record<string, unknown> };
    expect(written.agent).toMatchObject({ id });
    // Its name and emoji go on its contact card, never into the registration.
    expect(written.agent).not.toHaveProperty("name");
    expect(written.agent).not.toHaveProperty("identity");
    expect(ensureAgentCard).toHaveBeenCalledWith({ agentId: id, name: "Revive Success", emoji: "📋" });
  });
});

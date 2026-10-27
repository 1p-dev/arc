import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const teardown = vi.hoisted(() => ({
  fn: vi.fn(async () => ({ steps: [] as Array<Record<string, unknown>>, registrationRemoved: false })),
}));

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
  teardownAgentRegistration: teardown.fn,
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
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES", "HOME"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  // Workspaces resolve under resolvePlayerOneConfigHome(), which derives from HOME
  // -- PLAYER_ONE_STATE_DIR alone leaves them in the real ~/.1p.
  process.env.HOME = stateDir;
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

/**
 * CHUNK 13 PIN -- the agent_create rollback GATE.
 *
 * This is the invariant the 2026-07-07 forge hardening bought (engram
 * events 2026/07/07, "safe rollback via deletion teardown with re-checks to
 * avoid destroying concurrent winners"). Before it, a failed create tore down
 * by agentId alone, so a create that lost a race deleted the WINNER's live
 * agent: server-side Fold project delete, config prune, workspace to .trash.
 *
 * The gate says: never tear down an id that is REGISTERED in the fresh,
 * composed config. Its three arms are all asymmetric on purpose -- skipping
 * leaves a recoverable orphan, tearing down a live agent is unrecoverable --
 * and none of them was covered before this move. The moved code must keep
 * every one.
 */

/** Fail the central write in a way that reaches rollback (not the persisted branch). */
function failTheWrite() {
  configWrite.fault = Object.assign(new Error("disk went away"), { persisted: false });
}

/**
 * A concurrent create that WINS while ours is failing.
 *
 * It has to land at fault time, not before: seeded up front, the id trips
 * agent_create's own early "already exists" return and the rollback is never
 * reached, so the test would pass for the wrong reason.
 */
function winnerRegistersWhileWeFail(id: string) {
  configWrite.mutateConfigFile.mockImplementationOnce(async () => {
    fs.writeFileSync(
      configPath(),
      `${JSON.stringify({ agents: { list: [{ id, name: "the winner" }] } })}\n`,
    );
    throw Object.assign(new Error("we lost the race"), { persisted: false });
  });
}

async function createAndFail(id: string, params: Record<string, unknown> = {}) {
  const { createAgentCreateTool } = await import("../../runtime/src/agents/registry/create.js");
  return parse(
    await createAgentCreateTool().execute("call", {
      agentId: id,
      name: id,
      domain: "general",
      ...params,
    }),
  );
}

beforeEach(() => {
  teardown.fn.mockClear();
});

describe("the agent_create rollback gate", () => {
  it("tears down when the id is NOT registered -- the ordinary failed create", async () => {
    failTheWrite();
    const result = await createAndFail("gate-unregistered");

    expect(result).toMatchObject({ error: "agent_create_failed" });
    expect(result.rollbackSkipped).toBeUndefined();
    expect(teardown.fn).toHaveBeenCalledTimes(1);
  });

  it("SKIPS teardown when a concurrent create already registered the id", async () => {
    // The hazard the gate exists for: our create failed, theirs won. Tearing
    // down by id here would destroy their live agent.
    const id = "gate-concurrent-winner";
    winnerRegistersWhileWeFail(id);
    const result = await createAndFail(id);

    expect(teardown.fn).not.toHaveBeenCalled();
    expect(result.rollbackSkipped).toMatch(/registered in config/);
  });

  it("fails SAFE when the config cannot be read -- unreadable counts as registered", async () => {
    // We cannot prove the resources are unowned, so we must not destroy them.
    // The corruption has to arrive mid-create: an unreadable config at the
    // START returns config_not_found and never provisions anything, so the
    // rollback -- the thing under test -- is never reached.
    configWrite.mutateConfigFile.mockImplementationOnce(async () => {
      fs.writeFileSync(configPath(), "{ this is not json");
      throw Object.assign(new Error("disk went away"), { persisted: false });
    });
    const result = await createAndFail("gate-unreadable");

    expect(teardown.fn).not.toHaveBeenCalled();
    expect(result.rollbackSkipped).toMatch(/registered in config/);
  });

  it("asks the teardown to abort its prune if the id gets registered under the lock", async () => {
    // The gate read is outside the config lock, so the teardown re-checks
    // inside it. Losing this flag reopens the same race in a smaller window.
    failTheWrite();
    await createAndFail("gate-abort-prune");

    expect(teardown.fn).toHaveBeenCalledWith(
      expect.objectContaining({ abortPruneIfRegistered: true }),
    );
  });

  it("trashes the workspace only when this create brought it into existence", async () => {
    failTheWrite();
    await createAndFail("gate-fresh-workspace");
    expect(teardown.fn).toHaveBeenCalledWith(expect.objectContaining({ trashData: true }));

    // A workspace that existed before this create is not ours to trash.
    teardown.fn.mockClear();
    const existing = "gate-existing-workspace";
    // Through the resolver, not a hand-built path: workspaces live under the
    // config home, and this test is worthless if it seeds the wrong directory.
    const { playerOneWorkspaceDir } = await import("../../runtime/src/canon/paths.js");
    fs.mkdirSync(playerOneWorkspaceDir(existing), { recursive: true });
    failTheWrite();
    await createAndFail(existing);
    expect(teardown.fn).toHaveBeenCalledWith(expect.objectContaining({ trashData: false }));
  });

  it("reports the teardown's own steps back to the caller", async () => {
    teardown.fn.mockResolvedValueOnce({
      steps: [{ step: "config_prune", ok: true }],
      registrationRemoved: true,
    });
    failTheWrite();
    const result = await createAndFail("gate-steps");

    expect(result.rollback).toEqual([{ step: "config_prune", ok: true }]);
  });

  it("survives a teardown that throws, and still answers the caller", async () => {
    // A rollback failure must not replace the original error with its own.
    teardown.fn.mockRejectedValueOnce(new Error("teardown exploded"));
    failTheWrite();
    const result = await createAndFail("gate-teardown-throws");

    expect(result).toMatchObject({ error: "agent_create_failed" });
    expect(result.message).toMatch(/disk went away/);
  });
});

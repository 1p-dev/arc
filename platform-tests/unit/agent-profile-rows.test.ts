/**
 * The agent_profiles rows of agents made the real way, and what they change:
 * nothing an existing agent carries.
 *
 * Agent profiles (private-repo/1p/plans/agent-profiles/PLAN.md) keep a row
 * in 1p.db for every agent: `chosen` when somebody chose its profile,
 * `guessed` when it was worked out at its registration or by the boot's fill.
 * Either decides the agent's profile. Here `agent_create` registers the
 * agents (an ordinary one and a sandboxed one), the fill runs exactly as the
 * boot calls it, and everything a turn is built from -- the skills, the tools,
 * the tool policy, the instruction scopes and the prompt blocks -- is the same
 * after as before. A guessed row decides the profile and is not rewritten,
 * and no row but a chosen exact one moves a skill or a tool, which
 * deliberately wrong ones show.
 *
 * Every path that registers an agent writes its row at once, through one call
 * (runtime/src/agents/agent-record/settle.ts), which also clears what an
 * earlier agent of the id left. `agent_create` is driven here. The other
 * paths are driven in their own files, each through its real registration:
 * the `agents.create` RPC (gateway/server-methods/agents.create-workspace-row.test.ts),
 * the CLI's `agents add` (commands/agents.add.test.ts), an import
 * (a2a/pairing/remove-imported.test.ts) and the backup applier
 * (backup-agent-roundtrip.test.ts). A group change on the Tools tab is in
 * agent-tools-profile-row.test.ts.
 *
 * The harness is fresh-sandbox-agent-live.test.ts's. That the boot runs the
 * fill, once, after provisioning, and survives its failure is pinned in
 * runtime/src/gateway/player-one-boot.test.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { playerOneWorkspaceDir } from "../../runtime/src/canon/paths.js";

const { SANDBOX_CLI_REPLY } = vi.hoisted(() => ({
  SANDBOX_CLI_REPLY: JSON.stringify({
    present: true,
    user: "sbx-nova",
    uid: 4242,
    identityFile: "/home/sbx-nova/.ssh/id_ed25519",
    sshTarget: "sbx-nova@127.0.0.1",
  }),
}));

const configWrite = vi.hoisted(() => ({
  mutateConfigFile: vi.fn(),
  skip: Symbol.for("agent-profile-rows.skip"),
}));

// The real central write is not what is under test -- the files-only SHAPE of
// it is: the agent lands in `<state>/agents/<id>/agent.json` and 1p.json
// is left exactly as it was. This double reproduces that shape and nothing
// else, and in particular it never calls clearConfigSnapshotCache(), so the
// caches below have no in-process write signal to lean on either.
vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mutateConfigFile: configWrite.mutateConfigFile,
  SKIP_WRITE: configWrite.skip,
}));
vi.mock("../../runtime/src/agents/registry/agent-workspace-bootstrap.js", () => ({
  bootstrapAgentWorkspace: vi.fn(async () => ({ filesWritten: [] })),
}));
vi.mock("../../runtime/src/agents/registry/provision.js", () => ({
  avatarAssetsDir: () => "/does-not-exist",
  WORKER_PLUGIN_TOOLS: [],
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
vi.mock("../../runtime/src/agents/registry/delete.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/registry/delete.js")>()),
  teardownAgentRegistration: vi.fn(async () => ({ steps: [], registrationRemoved: false })),
}));

// The OS layer of a jail (`sudo sandbox-agent agent create`) is not available
// on a dev box and is not what is under test. Stand in for the CLI's presence
// and its one JSON reply.
vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  return { ...actual, default: actual, access: vi.fn(async () => {}) };
});
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    default: actual,
    // create.ts destructures `{ stdout }`, which is the promisified shape --
    // the real execFile carries a `util.promisify.custom` that returns it, so
    // the stand-in has to as well or the caller reads undefined.
    execFile: Object.assign(
      (_cmd: string, _args: string[], _opts: unknown, cb: (e: unknown, out: { stdout: string }) => void) =>
        cb(null, { stdout: SANDBOX_CLI_REPLY }),
      { [Symbol.for("nodejs.util.promisify.custom")]: async () => ({ stdout: SANDBOX_CLI_REPLY, stderr: "" }) },
    ),
  };
});

let stateDir: string;
let homeDir: string;
const savedEnv: Record<string, string | undefined> = {};

function configPath() {
  return path.join(stateDir, "1p.json");
}

function agentFilePath(agentId: string) {
  return path.join(stateDir, "agents", agentId, "agent.json");
}

function writeAgentFile(entry: Record<string, unknown>) {
  const file = agentFilePath(entry.id as string);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ schemaVersion: 1, agent: entry }, null, 2)}\n`);
}

function parse(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0]!.text);
}

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-profile-rows-"));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-profile-rows-home-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES", "PLAYER_ONE_HOME"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  process.env.PLAYER_ONE_HOME = homeDir;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(homeDir, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(stateDir, "agents"), { recursive: true, force: true });
  fs.writeFileSync(configPath(), `${JSON.stringify({ agents: { list: [] } })}\n`);
  // One ordinary agent already registered, so the caches below have something
  // real to answer with before the forge and are not merely empty.
  writeAgentFile({ id: "main", name: "Main", default: true, tools: { profile: "coding" } });
  configWrite.mutateConfigFile.mockReset();
  configWrite.mutateConfigFile.mockImplementation(async (mutator: any, options: any = {}) => {
    const config = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    const result = await mutator(config);
    for (const agentId of options.agentFileReviveIds ?? []) {
      const entry = config.agents?.list?.find((agent: { id?: string }) => agent.id === agentId);
      if (!entry) continue;
      writeAgentFile(entry);
    }
    return result;
  });
});

async function forge(agentId: string, sandbox: boolean) {
  const { createAgentCreateTool } = await import("../../runtime/src/agents/registry/create.js");
  return parse(
    await createAgentCreateTool().execute("call", {
      agentId,
      name: agentId === "nova" ? "Nova" : agentId,
      domain: "general",
      ...(sandbox ? { sandbox: true } : {}),
    }),
  );
}

/** The agent's registration, as the boot's tool sweep reads it (registry/provision.ts). */
function registration(agentId: string): { default?: boolean; tools?: { profile?: string } } {
  return JSON.parse(fs.readFileSync(agentFilePath(agentId), "utf8")).agent;
}

async function carried(agentId: string) {
  const { isAgentJailed } = await import("../../runtime/src/agents/policy/local-resource-principal.js");
  const { resolveRoleHint } = await import("../../runtime/src/agents/prompt-config/roles.js");
  const { getDefaultConfig, getEffectiveSkillsConfig, getEffectiveToolsConfig, readPromptConfig } = await import(
    "../../runtime/src/agents/prompt-config/config.js"
  );
  const { resolveAgentTools } = await import("../../runtime/src/agents/registry/provision-tool-policy.js");
  const { rendersInstructionHierarchy } = await import("../../runtime/src/agents/prompt-config/instruction-files.js");
  const { resolveAgentPromptBlocks } = await import("../../runtime/src/agents/agent-profiles/resolve.js");
  const jailed = isAgentJailed(agentId);
  // The agent's stored prompt-config.json, else the default its role seeds, as
  // the prompt builder and the prompt panel read it.
  const promptConfig = (await readPromptConfig(workspaceOf(agentId))) ?? getDefaultConfig(resolveRoleHint(agentId));
  const entry = registration(agentId);
  return {
    jailed,
    skills: getEffectiveSkillsConfig(promptConfig, agentId, jailed),
    tools: getEffectiveToolsConfig(promptConfig, agentId, jailed),
    // The role and the default flag as the sweep takes them, not a fixed worker.
    toolPolicy: resolveAgentTools(
      agentId,
      entry.tools?.profile === "messaging" ? "coordinator" : "worker",
      !!entry.default,
      jailed,
    ),
    instructionScopes: rendersInstructionHierarchy({ agentId, sandboxed: jailed }),
    blocks: resolveAgentPromptBlocks(agentId),
  };
}

function workspaceOf(agentId: string) {
  return playerOneWorkspaceDir(agentId);
}

const AGENTS = ["main", "scout", "nova", "lead"] as const;

async function carriedByAll() {
  const out: Record<string, unknown> = {};
  for (const agentId of AGENTS) {
    out[agentId] = await carried(agentId);
  }
  return out;
}

/** The boot's own call (gateway/player-one-boot.ts): no arguments, the registered agents read from disk. */
async function fillAtBoot() {
  const { fillGuessedAgentProfiles } = await import("../../runtime/src/agents/agent-profiles/fill.js");
  return fillGuessedAgentProfiles();
}

async function rows() {
  const { listStoredAgentProfileRows } = await import("../../runtime/src/agents/agent-profiles/store.js");
  return Object.fromEntries(listStoredAgentProfileRows().map(({ agentId, ...row }) => [agentId, row]));
}

const guessed = (profile: string, workerKind: string | null = null) => ({ profile, workerKind, provenance: "guessed" });

/** An ordinary and a sandboxed agent through agent_create, and a coordinator registered beside them. */
async function registerAgents() {
  expect(await forge("scout", false)).toMatchObject({ created: true, agentId: "scout" });
  expect(await forge("nova", true)).toMatchObject({ created: true, agentId: "nova", sandboxed: true });
  writeAgentFile({ id: "lead", name: "Lead", tools: { profile: "messaging" } });
}

describe("the agent_profiles rows of agents agent_create made", () => {
  beforeEach(async () => {
    const { closePlayerOneDb } = await import("../../runtime/src/player-one-db/database.js");
    closePlayerOneDb();
  });

  it("the fill guesses each agent's profile, and nothing any of them carries changes", async () => {
    await registerAgents();
    // A stored prompt-config.json with a skill list of its own, which the
    // skills are read from before any default.
    const { getDefaultConfig, writePromptConfig } = await import("../../runtime/src/agents/prompt-config/config.js");
    const stored = getDefaultConfig("worker");
    stored.skills = { forceLoaded: ["nano-guard", "a-skill-of-its-own"], hinted: ["things-we-can-do"] };
    fs.mkdirSync(workspaceOf("scout"), { recursive: true });
    await writePromptConfig(workspaceOf("scout"), stored);

    const before = await carriedByAll();
    // agent_create wrote its two agents' guessed rows as it made them; the
    // agents registered another way wait for the fill.
    expect(await rows()).toEqual({ scout: guessed("worker", "general"), nova: guessed("public") });
    const result = await fillAtBoot();
    const after = await carriedByAll();

    // The fill adds the other two, and finds nothing to change in the rows creation wrote.
    expect(result).toEqual({
      changed: 2,
      failed: [],
      registryUnreadable: false,
      debuggerSkillsRemoved: [],
      agents: 4,
      rowsDiffer: [],
    });
    expect(await rows()).toEqual({
      main: guessed("main"),
      scout: guessed("worker", "general"),
      nova: guessed("public"),
      lead: guessed("coordinator"),
    });
    expect(after).toEqual(before);
    expect((before.nova as { jailed: boolean }).jailed).toBe(true);
    expect((before.scout as { jailed: boolean }).jailed).toBe(false);
    expect((before.scout as { skills: { forceLoaded: string[] } }).skills.forceLoaded).toContain("a-skill-of-its-own");

    // The second boot writes nothing.
    expect((await fillAtBoot()).changed).toBe(0);
  });

  it("an agent made under an id an earlier agent left a tool group and a chosen row for has neither, and the fill finds its row as it would write it", async () => {
    const { getAgentToolConfig, loadToolConfigCache, setAgentToolConfig } = await import(
      "../../runtime/src/agents/tools/registry/agent-tool-config.js"
    );
    const { recordChosenAgentProfile } = await import("../../runtime/src/agents/agent-profiles/store.js");
    const { resolveAgentProfileId } = await import("../../runtime/src/agents/agent-profiles/resolve.js");
    // What a registration taken away by hand leaves under the id: a delete
    // would have cleared both.
    loadToolConfigCache();
    await setAgentToolConfig("scout", { group: "coordinator", deny: ["exec"] });
    await recordChosenAgentProfile({ agentId: "scout", profile: "coordinator" });

    expect(await forge("scout", false)).toMatchObject({ created: true, agentId: "scout" });

    // Neither is the new agent's: it is a worker, and its row says so before any restart.
    expect(getAgentToolConfig("scout")).toBeNull();
    expect((await rows()).scout).toEqual(guessed("worker", "general"));
    expect(resolveAgentProfileId("scout")).toBe("worker");

    // The boot's fill writes the row of main, registered by hand, and nothing for scout.
    expect(await fillAtBoot()).toMatchObject({ changed: 1, failed: [] });
    expect(await rows()).toEqual({ main: guessed("main"), scout: guessed("worker", "general") });
    expect((await fillAtBoot()).changed).toBe(0);
  });

  it("a guessed row decides the profile, the fill leaves a wrong one and names its agent, and none moves what an agent carries", async () => {
    await registerAgents();
    const { resolveAgentProfileId } = await import("../../runtime/src/agents/agent-profiles/resolve.js");
    const { writeGuessedAgentProfiles } = await import("../../runtime/src/agents/agent-profiles/store.js");
    const before = await carriedByAll();

    // Rows deliberately wrong for what each agent is.
    await writeGuessedAgentProfiles({
      guesses: [
        { agentId: "scout", profile: "passthrough" },
        { agentId: "nova", profile: "main" },
        { agentId: "main", profile: "worker" },
      ],
    });

    expect(resolveAgentProfileId("scout")).toBe("passthrough");
    expect(resolveAgentProfileId("main")).toBe("worker");
    // The jail is read first, and lead has no row yet.
    expect(resolveAgentProfileId("nova")).toBe("public");
    expect(resolveAgentProfileId("lead")).toBe("coordinator");
    expect(await carriedByAll()).toEqual(before);

    // The next boot writes lead's row only, and names the two whose row decides another profile.
    const result = await fillAtBoot();
    expect(result).toMatchObject({ changed: 1, agents: 4 });
    expect(result.rowsDiffer.toSorted((a, b) => a.agentId.localeCompare(b.agentId))).toEqual([
      { agentId: "main", row: "worker", facts: "main" },
      { agentId: "scout", row: "passthrough", facts: "worker" },
    ]);
    expect(await rows()).toMatchObject({
      scout: guessed("passthrough"),
      nova: guessed("main"),
      main: guessed("worker"),
      lead: guessed("coordinator"),
    });
    expect(await carriedByAll()).toEqual(before);
  });

  it("the row agent_create wrote decides after the registration is edited by hand, and the boot names the agent", async () => {
    await registerAgents();
    const { resolveAgentProfileId } = await import("../../runtime/src/agents/agent-profiles/resolve.js");
    const { invalidateAgentProfileFactsCache } = await import("../../runtime/src/agents/agent-profiles/guess.js");
    await fillAtBoot();
    expect((await rows()).scout).toEqual(guessed("worker", "general"));

    // A coordinator's tool base, which the facts alone read as a coordinator.
    writeAgentFile({ ...registration("scout"), id: "scout", tools: { profile: "messaging" } });
    invalidateAgentProfileFactsCache();

    expect(resolveAgentProfileId("scout")).toBe("worker");
    const result = await fillAtBoot();
    expect(result).toMatchObject({ changed: 0, agents: 4 });
    expect(result.rowsDiffer).toEqual([{ agentId: "scout", row: "worker", facts: "coordinator" }]);
    expect((await rows()).scout).toEqual(guessed("worker", "general"));
    expect(resolveAgentProfileId("scout")).toBe("worker");
  });

  it("a chosen row decides the profile, survives the fill, and moves no skill or tool unless its profile is exact", async () => {
    await registerAgents();
    const { resolveAgentProfileId } = await import("../../runtime/src/agents/agent-profiles/resolve.js");
    const { recordChosenAgentProfile } = await import("../../runtime/src/agents/agent-profiles/store.js");
    await fillAtBoot();
    const before = await carriedByAll();

    await recordChosenAgentProfile({ agentId: "scout", profile: "coordinator" });
    await fillAtBoot();

    expect(resolveAgentProfileId("scout")).toBe("coordinator");
    expect((await rows()).scout).toEqual({ profile: "coordinator", workerKind: null, provenance: "chosen" });
    expect(await carriedByAll()).toEqual(before);
  });

  it("on an instance whose default is a jail, agent_create records the agent without the default, and the jail is read first", async () => {
    const { resolveAgentProfileId } = await import("../../runtime/src/agents/agent-profiles/resolve.js");
    const defaultJail = { agents: { defaults: { sandbox: { mode: "all" } }, list: [] } };
    fs.writeFileSync(configPath(), `${JSON.stringify(defaultJail)}\n`);

    expect(await forge("scout", false)).toMatchObject({ created: true, agentId: "scout" });

    // The registration wrote the row at once: what the sweep makes scout, not the jail.
    expect(await rows()).toEqual({ scout: guessed("worker", "general") });
    expect(resolveAgentProfileId("scout")).toBe("public");
    const before = await carried("scout");
    expect(before.jailed).toBe(true);

    // The boot's fill adds main, registered by hand, the same way, and leaves scout's row.
    expect(await fillAtBoot()).toMatchObject({ changed: 1, failed: [] });
    expect(await rows()).toEqual({ main: guessed("main"), scout: guessed("worker", "general") });
    expect(resolveAgentProfileId("main")).toBe("public");
    expect(await carried("scout")).toEqual(before);

    // The default turned off: no row held the jail, so the next boot changes nothing.
    fs.writeFileSync(configPath(), `${JSON.stringify({ agents: { list: [] } })}\n`);
    expect((await fillAtBoot()).changed).toBe(0);
    expect(resolveAgentProfileId("scout")).toBe("worker");
    expect(resolveAgentProfileId("main")).toBe("main");
  });

  it("a table that cannot be read changes nothing: every agent carries what it does with no row", async () => {
    await registerAgents();
    const { getPlayerOneDb } = await import("../../runtime/src/player-one-db/database.js");
    // No row yet for anybody: what each agent carried before profiles were stored.
    const before = await carriedByAll();

    // A first boot whose migration threw before this table's step leaves the
    // connection open without it, and every read of it throws from then on.
    getPlayerOneDb().exec("DROP TABLE agent_profiles");
    expect(() => getPlayerOneDb().prepare("SELECT 1 FROM agent_profiles").get()).toThrow(/no such table/);

    expect(await carriedByAll()).toEqual(before);
  });
});

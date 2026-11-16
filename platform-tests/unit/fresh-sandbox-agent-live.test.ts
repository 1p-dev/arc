/**
 * A sandboxed agent forged on a running gateway must be fully itself on its
 * FIRST turn: its own tools reachable and advertised, its own prompt, its own
 * skills. On mai it was not. `call_say` answered `404 Tool not available`, was
 * never advertised, and the built prompt was the 97k-char operator nano prompt
 * (nano-agent-security and all) with no `call-reply` in it -- for eight minutes
 * and counting, until a restart. Every boot-swept agent on the same box worked,
 * which is the tell: the boot sweep is the only writer that got it right.
 *
 * Two causes, and this file holds both to the same forged agent:
 *
 *  A. `agent_create` built the jailed tool config by hand -- the `support`
 *     ceiling WITHOUT the jail union -- so the persisted exclusive `allow` had
 *     14 names and none of `call_say` or `sandbox_*`. Player One INTERSECTS that
 *     allow with the jail policy at construction, so the agent's own tools were
 *     stripped before the model ever saw them.
 *  B. `isAgentJailed` and `resolveAgentSkillRole` cached on the root config
 *     file's mtime. Under files-only agent storage (the default, and what mai
 *     runs) a create writes `<state>/agents/<id>/agent.json` and leaves
 *     1p.json byte-identical, so neither cache could see the new agent
 *     and every sandbox-aware decision on its first turn was made on "no".
 *
 * So NOTHING here drops a cache by hand. That is the whole point: the existing
 * suites that cover this ground -- agent-skill-role.test.ts, vault-tools.test.ts,
 * dynamic-tool-reprovision.test.ts, user-prompt-vault.test.ts,
 * context-connections-default-service.test.ts -- all call
 * `invalidateSandboxCache()` in a beforeEach for fixture isolation, which is
 * exactly the call production never makes, so none of them could ever have seen
 * this. The control below (the root config's mtime does not move across the
 * create) is what makes that meaningful.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SANDBOX_BUILTINS } from "player-one/plugin-sdk/tool-policy";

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
  skip: Symbol.for("fresh-sandbox-agent-live.skip"),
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

const SANDBOX_ONLY_TOOLS = ["call_say", "sandbox_search", "sandbox_skills_load", "sandbox_memory_search", "sandbox_search_get_file"];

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
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-sandbox-agent-live-"));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-sandbox-agent-home-"));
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

describe("a sandboxed agent forged on a running gateway", () => {
  it("is jailed, tooled and prompted as itself on its first turn, with no cache dropped by hand", async () => {
    const { listSandboxedAgents } = await import(
      "../../runtime/src/agents/sandbox/sandboxed-agents.js"
    );
    const { isAgentJailed } = await import("../../runtime/src/agents/policy/local-resource-principal.js");
    const { resolveAgentSkillRole } = await import("../../runtime/src/agents/skills/agent-skill-role.js");
    const { readAgentToolAllowlistSync } = await import("../../runtime/src/agents/tools/policy/allowlist.js");
    const { getDefaultConfig, getEffectiveSkillsConfig, getEffectiveToolsConfig } = await import(
      "../../runtime/src/agents/prompt-config/config.js"
    );

    // Prime BOTH caches against the pre-forge world, the way a running gateway
    // has them primed by the turns it served before the operator forged.
    expect(isAgentJailed("nova")).toBe(false);
    expect(resolveAgentSkillRole("main")).toBe("main");

    const rootBefore = fs.statSync(configPath());
    const created = await forge("nova", true);
    expect(created).toMatchObject({ created: true, agentId: "nova", sandboxed: true });

    // The control that makes the rest of this a real reading: files-only, so
    // the root document did not move. A cache keyed on it sees nothing.
    const rootAfter = fs.statSync(configPath());
    expect(rootAfter.mtimeMs).toBe(rootBefore.mtimeMs);
    expect(rootAfter.size).toBe(rootBefore.size);
    expect(fs.existsSync(agentFilePath("nova"))).toBe(true);

    // --- the verdict, with no invalidation in between ---
    expect(isAgentJailed("nova")).toBe(true);
    expect(listSandboxedAgents()).toContain("nova");
    expect(resolveAgentSkillRole("nova")).toBe("sandbox");

    // --- the persisted surface Player One intersects the constructed tools with ---
    const entry = JSON.parse(fs.readFileSync(agentFilePath("nova"), "utf8")).agent;
    for (const name of SANDBOX_ONLY_TOOLS) {
      expect(entry.tools.allow, `${name} must survive construction`).toContain(name);
    }
    expect(entry.tools.sandbox.tools.allow.toSorted()).toEqual([...SANDBOX_BUILTINS].toSorted());
    expect(entry.tools.allow).not.toContain("phone_line");
    expect(entry.tools.sandbox.tools.allow).not.toContain("phone_line");

    const allowlist = readAgentToolAllowlistSync("nova");
    expect(allowlist).not.toBeNull();
    for (const name of SANDBOX_ONLY_TOOLS) {
      expect([...allowlist!], `${name} must be reachable`).toContain(name);
    }
    // The owner's half of the telephone is not the jail's. A customer-facing
    // agent must never be able to name a line, let alone reconfigure one.
    expect([...allowlist!]).not.toContain("phone_line");

    // --- what the turn advertises ---
    const promptConfig = getDefaultConfig("sandbox");
    const advertised = getEffectiveToolsConfig(promptConfig, "nova", isAgentJailed("nova")).forceLoaded;
    for (const name of SANDBOX_ONLY_TOOLS) {
      expect(advertised, `${name} must be advertised`).toContain(name);
    }
    expect(advertised).not.toContain("phone_line");
    // The non-sandbox branch is recognisable by what only it carries.
    expect(advertised).not.toContain("tools_load");

    // --- what the turn force-loads ---
    const skills = getEffectiveSkillsConfig(promptConfig, "nova", isAgentJailed("nova")).forceLoaded;
    expect(skills.at(-1)).toBe("call-reply");
    expect(skills).not.toContain("nano-agent-security");
    expect(skills).not.toContain("nano-loop");
  });

  it("is registered with exactly what the next boot sweep would give it", async () => {
    // The bug's shape: the sweep was right and the create had drifted, so the
    // agent was broken until a restart and worked ever after. Pin the parity,
    // not just each side.
    const { resolveAgentTools } = await import("../../runtime/src/agents/registry/provision-tool-policy.js");
    await forge("nova", true);
    const entry = JSON.parse(fs.readFileSync(agentFilePath("nova"), "utf8")).agent;
    expect(entry.tools).toEqual(resolveAgentTools("nova", "worker", false, true));
  });

  it("leaves an ordinary forged agent unjailed", async () => {
    // Guard the guard: if the sandbox verdict were stuck ON, every assertion
    // above would pass for the wrong reason.
    const { isAgentJailed } = await import("../../runtime/src/agents/policy/local-resource-principal.js");
    const { resolveAgentSkillRole } = await import("../../runtime/src/agents/skills/agent-skill-role.js");
    await forge("ordinary", false);
    expect(isAgentJailed("ordinary")).toBe(false);
    expect(resolveAgentSkillRole("ordinary")).toBe("worker");
  });

  it("sees an existing agent's sandbox flag being turned on, which moves neither the root nor the agents dir", async () => {
    // The one change the two stats cannot catch: an in-place edit of an
    // agent.json already on disk. The generation bumped by
    // clearConfigSnapshotCache() -- the single in-process "a config write
    // committed" signal, which fires on agent-file-only commits -- is what
    // covers it, and this is the only caller of it here.
    const { isAgentJailed } = await import("../../runtime/src/agents/policy/local-resource-principal.js");
    const { clearConfigSnapshotCache } = await import("../../runtime/src/config/io.js");

    writeAgentFile({ id: "later", name: "Later", tools: { profile: "coding" } });
    expect(isAgentJailed("later")).toBe(false);

    const agentsDirBefore = fs.statSync(path.join(stateDir, "agents"));
    const rootBefore = fs.statSync(configPath());
    writeAgentFile({ id: "later", name: "Later", sandbox: { mode: "all" }, tools: { profile: "coding" } });
    expect(fs.statSync(configPath()).mtimeMs).toBe(rootBefore.mtimeMs);
    expect(fs.statSync(path.join(stateDir, "agents")).mtimeMs).toBe(agentsDirBefore.mtimeMs);

    clearConfigSnapshotCache();
    expect(isAgentJailed("later")).toBe(true);
  });
});

/**
 * The same flaw in a third cache: the tool allowlist the turn's tools phase
 * reads (`readAgentToolAllowlistSync`). On mai (2026-11-10) an ordinary agent
 * forged on a running gateway was missing from it, so it read as an empty
 * allowlist, the turn decider answered nothing, and nothing means "no filter":
 * every tool the agent's policy allows went out in full on every call, nothing
 * deferred (91 schemas, about 156 kB), until a restart. The sandbox case
 * above never caught it because it reads the allowlist only after the create,
 * on a cold cache. Here the cache is warm first, as a running gateway's is.
 */
describe("an ordinary agent forged on a running gateway", () => {
  async function warmAllowlistThenForge(agentId: string) {
    const { readAgentToolAllowlistSync } = await import("../../runtime/src/agents/tools/policy/allowlist.js");
    expect(readAgentToolAllowlistSync("main")?.size).toBeGreaterThan(0);
    expect(readAgentToolAllowlistSync(agentId)).toEqual(new Set());
    const rootBefore = fs.statSync(configPath());
    expect(await forge(agentId, false)).toMatchObject({ created: true, agentId });
    expect(fs.statSync(configPath()).mtimeMs).toBe(rootBefore.mtimeMs);
    return readAgentToolAllowlistSync;
  }

  it("is in the allowlist its first turn is filtered by, so the turn defers its tools", async () => {
    const readAgentToolAllowlistSync = await warmAllowlistThenForge("pip");
    const { gatherToolVisibilityTurnInputs } = await import("../../runtime/src/agents/tools/policy/turn-visibility.js");
    const { resolveTurnAllowList } = await import("../../runtime/src/agents/tools/policy/turn-allow-list.js");
    const { getDefaultConfig } = await import("../../runtime/src/agents/prompt-config/config.js");

    // Its own policy (this file stubs WORKER_PLUGIN_TOOLS to nothing, so it
    // is agent_create's short list plus the runtime floor), not the empty set
    // an agent missing from the cache reads as.
    const allowlist = [...(readAgentToolAllowlistSync("pip") ?? [])];
    expect(allowlist).toEqual(expect.arrayContaining(["web_search", "tools_load", "teammate"]));

    // The decider's answer for the first turn. Empty would mean "no filter":
    // every tool the policy allows, in full, nothing deferred.
    const allow = resolveTurnAllowList(
      gatherToolVisibilityTurnInputs(getDefaultConfig("worker"), "pip", "agent:pip:aa:first-turn"),
    );
    expect(allow.length).toBeGreaterThan(0);
    expect(allow).toContain("tools_load");
  });

  it("loses a tool the operator denies on its agent.json, which moves neither the root nor the agents dir", async () => {
    // The approval card's write: an in-place edit of the agent's own file,
    // committed through the config write, whose one in-process signal is
    // clearConfigSnapshotCache().
    const readAgentToolAllowlistSync = await warmAllowlistThenForge("pip");
    const { clearConfigSnapshotCache } = await import("../../runtime/src/config/io.js");
    expect(readAgentToolAllowlistSync("pip")).toContain("web_search");

    const entry = JSON.parse(fs.readFileSync(agentFilePath("pip"), "utf8")).agent;
    const agentsDirBefore = fs.statSync(path.join(stateDir, "agents"));
    const rootBefore = fs.statSync(configPath());
    writeAgentFile({ ...entry, tools: { ...entry.tools, deny: [...(entry.tools.deny ?? []), "web_search"] } });
    expect(fs.statSync(configPath()).mtimeMs).toBe(rootBefore.mtimeMs);
    expect(fs.statSync(path.join(stateDir, "agents")).mtimeMs).toBe(agentsDirBefore.mtimeMs);
    clearConfigSnapshotCache();
    expect(readAgentToolAllowlistSync("pip")).not.toContain("web_search");
  });
});

/**
 * The same agent through a 1p.json the operator edited by hand. The runtime
 * reads the file as JSON5; the allowlist reader used a strict `JSON.parse`, so
 * one comment in the file gave every agent an empty allowlist and every turn
 * an empty decision.
 */
describe("an agent forged on a running gateway, with a hand-edited 1p.json", () => {
  it("keeps its allowlist and its first turn's kernel when the file carries a comment", async () => {
    const { readAgentToolAllowlistSync } = await import("../../runtime/src/agents/tools/policy/allowlist.js");
    const { gatherToolVisibilityTurnInputs } = await import("../../runtime/src/agents/tools/policy/turn-visibility.js");
    const { resolveTurnAllowList } = await import("../../runtime/src/agents/tools/policy/turn-allow-list.js");
    const { getDefaultConfig } = await import("../../runtime/src/agents/prompt-config/config.js");
    expect(await forge("pip", false)).toMatchObject({ created: true, agentId: "pip" });

    const root = fs.readFileSync(configPath(), "utf8").trim();
    fs.writeFileSync(configPath(), `// the operator's note\n${root.replace(/\}$/, ",}")}\n`);
    expect(() => JSON.parse(fs.readFileSync(configPath(), "utf8"))).toThrow();

    expect(readAgentToolAllowlistSync("pip")).toContain("tools_load");
    const allow = resolveTurnAllowList(
      gatherToolVisibilityTurnInputs(getDefaultConfig("worker"), "pip", "agent:pip:aa:first-turn"),
    );
    expect(allow).toContain("tools_load");
  });
});


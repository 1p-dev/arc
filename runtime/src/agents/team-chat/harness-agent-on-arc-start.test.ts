import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../../chat-catalog/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { RoutingPredicate } from "../../config/types.model-routing.js";
import type { CallGatewayOptions } from "../../gateway/call.js";
import type { HarnessPoolScope } from "../../gateway/harness-pool/effective-pool.js";
import { sessionsHandlers } from "../../gateway/server-methods/sessions.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../../plugins/runtime/index.js";
import {
  createProject,
  getSessionProjectId,
  linkEntity,
  setSessionProjectId,
  updateProject,
} from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { NATIVE_TARGET_NOT_STATED, readSessionTarget } from "../../sessions/session-target.js";
import { __testing as turnChainTesting, recordTeamChatStart } from "../../sessions/team-chat-turn-chain.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import { holdPhoneLineCall } from "../../voice/phone-line-calls.js";
import type { StartAutoAnswer } from "../agent-harness/auto-before-start.js";
import { resolveSessionStartTarget } from "../agent-harness/session-target-decision.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agent-harness/store.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { resolveActivePoolForContext, sessionRowPoolInput } from "../routing/active-pool.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import {
  closeRoutingStore,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../routing/store.js";
import { isAuthorizedSessionAgent } from "../session-agent-authority.js";
import { __clearAllowlistCache } from "../tools/policy/allowlist.js";
import { createTeammateTool } from "../tools/teammate-tool.js";
import { startHarnessTeammate } from "./start-harness.js";
import { startMayAskAuto } from "./start-may-ask-auto.js";
import { setTeamChatDbPathForTests } from "./thread-store.js";

/** Auto's question before a start's place is settled: recorded with the pool it would be paid from, and not asked. */
const askAuto = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../agent-harness/auto-before-start.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-harness/auto-before-start.js")>()),
  askAutoAtStart: askAuto,
}));

/** A `teammate` start of a harness agent on Arc, through the gateway's own `sessions.create` and `sessions.patch`. */

const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_HOME"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const STARTER = "agent:main:main";

let scratch = "";
let cfg: PlayerOneConfig = {};
let projectId = "";
let delivered: string[] = [];

type Answer = { ok: boolean; payload?: Record<string, unknown>; error?: { message?: string } };

async function gateway(
  method: string,
  params: Record<string, unknown>,
  internal: Record<string, unknown> | undefined = { allowAcpSessionCreate: true, allowMessageOrigin: true },
): Promise<Answer> {
  let answer: Answer | undefined;
  await sessionsHandlers[method]({
    params,
    respond: ((ok: boolean, payload?: Record<string, unknown>, error?: Answer["error"]) => {
      answer = { ok, payload, error };
    }) as never,
    req: { type: "req", id: "1", method },
    client: { connect: { role: "operator", scopes: ["operator.admin"] }, internal } as never,
    isWebchatConnect: () => false,
    context: {
      broadcastToConnIds: vi.fn(),
      getSessionEventSubscriberConnIds: () => new Set<string>(),
      loadGatewayModelCatalog: async () => [],
      logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    } as never,
  });
  if (!answer) {
    throw new Error(`${method} did not answer`);
  }
  return answer;
}

async function startOnArc(
  agentId: string,
  args: Record<string, unknown> = {},
  starter = STARTER,
): Promise<{ status?: string; error?: string; sessionKey?: string }> {
  const tool = createTeammateTool({
    agentSessionKey: starter,
    runId: "run-start",
    sandboxed: false,
    config: cfg,
    callGateway: async <T = Record<string, unknown>>(opts: CallGatewayOptions): Promise<T> => {
      const answer = await gateway(opts.method, (opts.params ?? {}) as Record<string, unknown>);
      if (!answer.ok) {
        throw new Error(answer.error?.message);
      }
      return answer.payload as T;
    },
  });
  const res = await tool.execute("tc-arc", {
    action: "start",
    agentId,
    title: "Start on Arc",
    message: "Run on Arc",
    runOn: "arc",
    ...args,
  });
  return res.details as { status?: string; error?: string; sessionKey?: string };
}

const SUB = "anthropic:sub";
const SECOND = "openai-codex:sub";
const KEY = "openai:key";

/** Two sign-ins and a key; `off` are the sign-ins agents may not use. */
function accounts(...off: string[]): AuthProfileStore {
  const expires = Date.now() + 3_600_000;
  return {
    version: 1,
    profiles: {
      [SUB]: { type: "oauth", provider: "anthropic", access: "tok-a", expires },
      [SECOND]: { type: "oauth", provider: "openai-codex", access: "tok-c", expires },
      [KEY]: { type: "api_key", provider: "openai", key: "fixture" },
    },
    usageStats: {},
    accountPlace: { [SUB]: "routable", [SECOND]: "routable", [KEY]: "routable" },
    agentUse: Object.fromEntries(
      off.map((id) => [id, { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" }]),
    ),
  };
}

function putInPool(...accountOrder: string[]): void {
  writeAccountPool({
    id: "arc-pool",
    name: "Arc Pool",
    isDefault: false,
    strategy: { kind: "inherit" },
    accountOrder,
    allowedHarnesses: ["arc"],
  });
}

/** By name, and by a routing entry that names Arc without a model Arc can read. */
const WAYS_ONTO_ARC = [{ requestedHarness: "arc" as const }, { routingEntries: ["claude-opus-4-6[harness=arc]"] }];

const decide = (way: (typeof WAYS_ONTO_ARC)[number], forAgent = true, store?: AuthProfileStore) =>
  resolveSessionStartTarget({
    agentId: "coder-a",
    cfg,
    poolScope: { projectId },
    forAgent,
    ...(store ? { store } : {}),
    ...way,
  });

const rowOf = (key: string, agentId = "coder-a") =>
  SessionStore.get(resolveStorePath(cfg.session?.store, { agentId }), key);

beforeEach(async () => {
  closeRoutingStore();
  closePlayerOneDb();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-agent-on-arc-start-"));
  const stateDir = path.join(scratch, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "catalog.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  setTeamChatDbPathForTests(path.join(stateDir, "team-chat.db"));
  flushRouterCaches();
  cfg = {
    acp: { enabled: true },
    session: { store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main" }, { id: "coder-a" }, { id: "planner", tools: { profile: "coding" } }] },
  };
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(cfg));
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  saveAuthProfileStore(accounts());
  await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
  writeAccountPool({
    id: "arc-pool",
    name: "Arc Pool",
    isDefault: false,
    strategy: { kind: "inherit" },
    accountOrder: ["anthropic:sub"],
    allowedHarnesses: ["arc"],
  });
  projectId = createProject({ name: "Runs on Arc" }).id;
  updateProject(projectId, { defaultPoolId: "arc-pool", allowedPools: ["arc-pool"] });
  linkEntity("agent", "coder-a", projectId);
  linkEntity("agent", "planner", projectId);
  setSessionProjectId(STARTER, projectId);
  await SessionStore.upsert(resolveStorePath(cfg.session?.store, { agentId: "main" }), STARTER, {
    sessionId: "sid-starter",
    updatedAt: Date.now(),
  });
  delivered = [];
  const unused = async () => {
    throw new Error("unused");
  };
  setGatewaySessionInputRuntime({
    deliver: async (input) => {
      delivered.push(input.sessionKey);
      return { deliveryId: "del-1", status: "queued" };
    },
    ensureTarget: unused,
    deliveryStatus: unused,
    cancel: unused,
  });
});

afterEach(() => {
  clearGatewaySessionInputRuntime();
  setTeamChatDbPathForTests(null);
  turnChainTesting.reset();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("a harness agent started on Arc by a teammate", () => {
  it("is created, filed and paid from its project's pool, and may take its first turn", async () => {
    const started = await startOnArc("coder-a");
    expect(started.status, started.error).toBe("accepted");
    const key = String(started.sessionKey);
    expect(delivered).toEqual([key]);
    const row = rowOf(key);
    expect(readSessionTarget({ sessionKey: key, entry: row })).toMatchObject({
      status: "valid",
      target: { kind: "native", harness: "arc", agentId: "coder-a" },
    });
    expect(row?.harnessChosenBy).toEqual({ by: "agent" });
    expect(row?.spawnedBy).toBe(STARTER);
    expect(getSessionProjectId(key)).toBe(projectId);
    expect(resolveActivePoolForContext({ ...sessionRowPoolInput(row), agentId: "coder-a", projectId }).poolId).toBe(
      "arc-pool",
    );
    expect(isAuthorizedSessionAgent({ cfg, sessionKey: key, entry: row })).toBe(true);
  });
});

describe("the accounts a harness agent's chat on Arc may start on", () => {
  it("starts nothing for an agent when agents may use none of the pool's accounts that serve chat", async () => {
    putInPool(SUB, SECOND);
    saveAuthProfileStore(accounts(SUB, SECOND));
    for (const way of WAYS_ONTO_ARC) {
      expect(await decide(way)).toMatchObject({ kind: "refused", code: "pool_accounts_off_for_agents" });
      expect(await decide(way, false, accounts(SUB, SECOND))).toMatchObject({ kind: "native" });
    }
    const refused = await startOnArc("coder-a");
    expect(refused).toMatchObject({ status: "error", error: expect.stringContaining("Let my agents use it") });
    expect(delivered).toEqual([]);
  });

  it("starts when agents may use one of them, or when the pool holds only a key", async () => {
    putInPool(SUB, SECOND);
    saveAuthProfileStore(accounts(SUB));
    expect(await decide(WAYS_ONTO_ARC[0])).toMatchObject({ kind: "native" });
    saveAuthProfileStore(accounts(SUB, SECOND));
    putInPool(KEY);
    expect(await decide(WAYS_ONTO_ARC[0])).toMatchObject({ kind: "native" });
  });

  it("leaves out an account kept for a person's pick, unless the start names it", async () => {
    const PICKED = "anthropic:picked";
    const MODEL = "anthropic/claude-opus-4-6";
    const withPicked = (base: AuthProfileStore): AuthProfileStore => ({
      ...base,
      profiles: { ...base.profiles, [PICKED]: { ...base.profiles[SUB] } },
      accountPlace: { ...base.accountPlace, [PICKED]: "not_routable" },
    });
    const model = { routingEntries: [`${MODEL}[harness=arc]`] };
    putInPool(SUB, PICKED);
    saveAuthProfileStore(withPicked(accounts(SUB)));
    expect(await decide(WAYS_ONTO_ARC[0])).toMatchObject({ kind: "refused", code: "pool_accounts_off_for_agents" });
    expect(await decide(model)).toMatchObject({ kind: "refused", code: "pool_no_usable_account" });
    expect(await decide({ routingEntries: [`${MODEL}@${PICKED}[harness=arc]`] })).toMatchObject({ kind: "native" });
    saveAuthProfileStore(withPicked(accounts()));
    expect(await decide(WAYS_ONTO_ARC[0])).toMatchObject({ kind: "native" });
    expect(await decide(model)).toMatchObject({ kind: "native" });
  });

  it("counts only accounts that serve chat, and leaves a pool with none to the turn", async () => {
    putInPool(SUB, KEY);
    const at = "2026-12-01T00:00:00.000Z";
    saveAuthProfileStore({ ...accounts(SUB), arcUse: { [KEY]: { allowed: false, by: "operator", at } } });
    expect(await decide(WAYS_ONTO_ARC[0])).toMatchObject({ kind: "refused", code: "pool_accounts_off_for_agents" });
    putInPool();
    expect(await decide(WAYS_ONTO_ARC[0])).toMatchObject({ kind: "native" });
  });
});

describe("sessions.create with nativeTarget", () => {
  const key = "agent:coder-a:subagent:a2a-22222222-2222-4222-8222-222222222222";
  const params = { key, agentId: "coder-a", nativeTarget: true };

  it("is refused from a connection that is not the runtime's own", async () => {
    for (const internal of [{}, { allowMessageOrigin: true }]) {
      expect(await gateway("sessions.create", params, internal)).toMatchObject({
        ok: false,
        error: { message: NATIVE_TARGET_NOT_STATED },
      });
    }
    expect(rowOf(key)).toBeUndefined();
  });

  it("makes only a new chat, of a registered agent, and keeps the target out of the answer", async () => {
    const made = await gateway("sessions.create", params);
    expect(made.ok, made.error?.message).toBe(true);
    expect(made.payload?.entry).not.toHaveProperty("sessionTarget");
    expect((await gateway("sessions.create", params)).ok).toBe(false);
    const unknown = { ...params, key: key.replace("coder-a", "nobody"), agentId: "nobody" };
    expect((await gateway("sessions.create", unknown)).error?.message).toContain("unknown agent id");
  });

  it("is what lets a harness agent's chat be made outside its harness", async () => {
    const answer = await gateway("sessions.create", { key, agentId: "coder-a" });
    expect(answer.error?.message).toContain("unknown agent id");
    expect(rowOf(key)).toBeUndefined();
  });
});

/** A pool of the project's own accounts that allows only these. */
function writePool(id: string, name: string, allowedHarnesses: Array<"arc" | "claude">): void {
  writeAccountPool({
    id,
    name,
    isDefault: false,
    strategy: { kind: "inherit" },
    accountOrder: [SUB],
    allowedHarnesses,
  });
}

/** The chat's row, whole: an `upsert` over the starter's row would keep that row's pool, which is none. */
const putRow = async (key: string, agentId: string, row: Partial<SessionEntry>) => {
  setSessionProjectId(key, projectId);
  await SessionStore.replace(resolveStorePath(cfg.session?.store, { agentId }), key, {
    sessionId: `sid-${key}`,
    updatedAt: 1,
    ...row,
  });
};

describe.each(["coder-a", "planner"])("the pool a start of %s on Arc is checked on", (agentId) => {
  const LEAD = "agent:main:subagent:lead";
  const LABEL = "release-writer";

  /** The starter's chat and the chat of a lead below it, each on a pool the operator picked. */
  async function putStarterAndLead(starterPool: string, leadPool: string): Promise<void> {
    const picked = { poolAssignedBy: "operator" as const };
    await putRow(STARTER, "main", { poolId: starterPool, ...picked });
    await putRow(LEAD, "main", { spawnedBy: STARTER, poolId: leadPool, ...picked });
    expect([rowOf(STARTER, "main")?.poolId, rowOf(LEAD, "main")?.poolId]).toEqual([starterPool, leadPool]);
    // The lead's worker, which held the label and was stopped.
    await putRow(`agent:${agentId}:subagent:a2a-old`, agentId, { spawnedBy: LEAD, label: LABEL, status: "killed" });
  }

  beforeEach(() => {
    writePool("claude-pool", "Claude Pool", ["claude"]);
    updateProject(projectId, { defaultPoolId: "arc-pool", allowedPools: ["arc-pool", "claude-pool"] });
  });

  it("is the one it names, whatever the starter's allows", async () => {
    await putRow(STARTER, "main", { poolId: "claude-pool", poolAssignedBy: "operator" });
    const named = await startOnArc(agentId, { poolId: "arc-pool" });
    expect(named.status, named.error).toBe("accepted");
    expect(rowOf(String(named.sessionKey), agentId)?.poolId).toBe("arc-pool");

    await putRow(STARTER, "main", { poolId: "arc-pool", poolAssignedBy: "operator" });
    delivered = [];
    expect(await startOnArc(agentId, { poolId: "claude-pool" })).toMatchObject({
      status: "error",
      error: expect.stringContaining('Account pool "Claude Pool" does not allow Arc'),
    });
    expect(delivered).toEqual([]);
  });

  it("is its new lead's when it takes over an ended session's label", async () => {
    await putStarterAndLead("claude-pool", "arc-pool");
    const taken = await startOnArc(agentId, { label: LABEL });
    expect(taken.status, taken.error).toBe("accepted");
    expect(rowOf(String(taken.sessionKey), agentId)).toMatchObject({
      label: LABEL,
      spawnedBy: LEAD,
      poolId: "arc-pool",
      poolAssignedBy: "inherited",
    });
  });

  it("refuses a take-over whose new lead's pool does not allow Arc, and leaves the label where it was", async () => {
    await putStarterAndLead("arc-pool", "claude-pool");
    expect(await startOnArc(agentId, { label: LABEL })).toMatchObject({
      status: "error",
      error: expect.stringContaining('Account pool "Claude Pool" does not allow Arc'),
    });
    expect(delivered).toEqual([]);
    expect(rowOf(`agent:${agentId}:subagent:a2a-old`, agentId)?.label).toBe(LABEL);
  });

  it("is the starter's for a label nobody holds", async () => {
    await putStarterAndLead("arc-pool", "claude-pool");
    const started = await startOnArc(agentId, { label: "another-place" });
    expect(started.status, started.error).toBe("accepted");
    expect(rowOf(String(started.sessionKey), agentId)).toMatchObject({ spawnedBy: STARTER, poolId: "arc-pool" });
  });
});

const MODEL = "anthropic/claude-opus-4-6";

/** A `teammate` start through the harness door, with the spawn recorded and not made. */
async function startThroughHarnessDoor(agentId: string, args: Record<string, unknown>, auto?: StartAutoAnswer) {
  const spawned: Array<string | undefined> = [];
  const listedOn: Array<string | undefined> = [];
  const answer = await startHarnessTeammate(
    { agentId, title: "Start on Claude Code", message: "Run there", ...args },
    { agentSessionKey: STARTER, config: cfg },
    {
      spawn: async (params) => {
        spawned.push(params.harness);
        return { status: "accepted", childSessionKey: `agent:${agentId}:acp:new`, runId: "run-1" };
      },
      drives: async () => true,
      mayStartHarness: async () => true,
      startOutsideRouting: async (_input, _options, start) => ({ result: await start() }),
      models: async ({ poolScope }) => {
        listedOn.push(poolScope?.sessionPoolId);
        return { agentId, harness: "claude", models: [MODEL], source: "arc", agentDefault: MODEL };
      },
      arcTeams: { read: () => undefined, write: async () => true },
      agentUse: { readFacts: async () => ({ kind: "untouched" }) },
      store: accounts(),
    },
    auto,
  );
  return { answer, spawned, listedOn };
}

describe("an ordinary agent started by an agent on another pool", () => {
  const cases: Array<[string, RoutingPredicate[], StartAutoAnswer | undefined]> = [
    ["on its own route", [{ provider: "agent", value: "planner" }], undefined],
    [
      "on a shared rule, on the model Auto picked",
      [{ provider: "agent", op: "in", value: ["planner", "main"] }],
      { model: MODEL, row: { autoModelAsked: true } },
    ],
  ];

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription")).each(cases)(
    "%s is judged, and its models are listed, on the pool it takes over",
    async (_name, when, auto) => {
      writePool("arc-pool", "Arc Pool", ["arc"]);
      writePool("claude-pool", "Claude Pool", ["claude"]);
      updateProject(projectId, { defaultPoolId: "arc-pool", allowedPools: ["arc-pool", "claude-pool"] });
      await putRow(STARTER, "main", { poolId: "claude-pool", poolAssignedBy: "operator" });
      writeRoutingTable({
        rules: [
          {
            id: "agent-planner",
            when,
            use: { models: [`${MODEL}[harness=claude]`] },
          },
        ],
      });
      flushRouterCaches();
      const { answer, spawned, listedOn } = await startThroughHarnessDoor("planner", {}, auto);
      expect(answer.status, String(answer.error)).toBe("accepted");
      expect(spawned).toEqual(["claude"]);
      expect(listedOn).toEqual(["claude-pool"]);
    },
  );
});

describe.each(["coder-a", "planner"])("a rule of %s whose first entry is for Arc", (agentId) => {
  beforeEach(async () => {
    // The agent's own pool allows both; the starter's, which the new chat takes over, allows only Claude Code.
    writePool("both-pool", "Both Pool", ["arc", "claude"]);
    writePool("claude-pool", "Claude Pool", ["claude"]);
    updateProject(projectId, { defaultPoolId: "both-pool", allowedPools: ["both-pool", "claude-pool"] });
    await putRow(STARTER, "main", { poolId: "claude-pool", poolAssignedBy: "operator" });
  });

  const routeTo = (first: string) => {
    writeRoutingTable({
      rules: [
        {
          // On more than this agent: on an ordinary agent's own route, Arc by name would end the start.
          id: "arc-then-claude",
          when: [{ provider: "agent", op: "in", value: [agentId, "main"] }],
          use: { models: [`${first}[harness=arc]`, `${MODEL}[harness=claude]`] },
        },
      ],
    });
    flushRouterCaches();
  };

  it("ends the start there when the entry names an account and the chat's pool does not allow Arc", async () => {
    routeTo(`${MODEL}@${SUB}`);
    const { answer, spawned } = await startThroughHarnessDoor(agentId, {});
    expect(answer.status).toBe("error");
    expect(answer.error).toContain('Account pool "Claude Pool" does not allow Arc');
    expect(answer.error).toContain("no later entry was tried in its place");
    expect(spawned).toEqual([]);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "goes on to the next entry when it names none",
    async () => {
      routeTo(MODEL);
      const { answer, spawned } = await startThroughHarnessDoor(agentId, {});
      expect(answer.status, String(answer.error)).toBe("accepted");
      expect(spawned).toEqual(["claude"]);
    },
  );
});

describe("whether a start may ask Auto before its place is settled", () => {
  const may = (args: Record<string, unknown> = {}, agentId = "planner", extra: Record<string, unknown> = {}) =>
    startMayAskAuto({ agentId, cfg, args, options: { agentSessionKey: STARTER, runId: "run-start", ...extra } });

  it("may for an agent of the starter's project, on a pool the project allows", async () => {
    expect(await may()).toBe(true);
    expect(await may({ poolId: "arc-pool" })).toBe(true);
  });

  it("may on the pool the operator picked for the starter and its chats, though the project doesn't list it", async () => {
    writePool("foreign-pool", "Foreign Pool", ["arc"]);
    await putRow(STARTER, "main", { poolId: "foreign-pool", poolAssignedBy: "operator", poolCoversChildren: true });
    expect(await may({ poolId: "foreign-pool" })).toBe(true);
  });

  it("may not for a start that would be refused, or put on a card", async () => {
    writePool("foreign-pool", "Foreign Pool", ["arc"]);
    expect(await may({ poolId: "foreign-pool" })).toBe(false);
    expect(await may({ poolId: "no-such-pool" })).toBe(false);
    expect(await may({ project: "No such project" })).toBe(false);
    expect(await may({ auto: true, effort: "high" })).toBe(false);
    expect(await may({}, "nobody")).toBe(false);
    expect(await may({ project: createProject({ name: "Elsewhere" }).id })).toBe(false);
  });

  it("keeps Auto on past chain hop 500, and turns it off at 500 starts from the starter", async () => {
    expect(await may({}, "planner", { teamChatChain: { id: "c1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS + 20 } })).toBe(true);
    for (let i = 1; i <= TEAM_CHAT_MAX_CAUSAL_HOPS; i++) {
      recordTeamChatStart(STARTER, `agent:planner:subagent:auto-cap-${i}`);
    }
    expect(await may()).toBe(false);
  });
});

describe("the pool Auto's question before a start is paid from", () => {
  const CALLER = "voice:15550001111";
  const LEAD = "agent:main:subagent:lead";
  const LABEL = "release-writer";
  let hangUp = () => {};

  /** A start that names neither a model nor where it runs, so Auto is due. */
  const start = (args: Record<string, unknown> = {}, starter = CALLER) =>
    startOnArc("planner", { runOn: undefined, ...args }, starter);
  const askedOn = (poolId: string) => {
    expect(askAuto).toHaveBeenCalledTimes(1);
    expect(askAuto).toHaveBeenCalledWith(
      expect.objectContaining({ poolScope: expect.objectContaining({ sessionPoolId: poolId }) }),
    );
  };
  /** An ended session holds the label, under a manager on its own pool that names the call's chat as `callerKey`. */
  async function putLabelUnderManager(callerKey: string): Promise<void> {
    await putRow(LEAD, "main", { spawnedBy: callerKey, poolId: "lead-pool", poolAssignedBy: "operator" });
    await putRow("agent:planner:subagent:a2a-old", "planner", { spawnedBy: LEAD, label: LABEL, status: "killed" });
  }

  beforeEach(async () => {
    askAuto.mockClear();
    writePool("line-pool", "Line Pool", ["arc"]);
    writePool("lead-pool", "Lead Pool", ["arc"]);
    await putRow(CALLER, "main", {});
    setSessionProjectId(`agent:main:${CALLER}`, projectId);
    hangUp = holdPhoneLineCall(CALLER, "line-pool");
  });

  afterEach(() => {
    hangUp();
  });

  it("is the phone line's during its call, as the new chat's is", async () => {
    const started = await start();
    expect(started.status, started.error).toBe("accepted");
    askedOn("line-pool");
    expect(rowOf(String(started.sessionKey), "planner")?.poolId).toBe("line-pool");
  });

  it("is the phone line's when the start names that pool, though the project doesn't list it", async () => {
    const started = await start({ poolId: "line-pool" });
    expect(started.status, started.error).toBe("accepted");
    askedOn("line-pool");
  });

  it("is the phone line's when only the call's full key leads to a label under another manager", async () => {
    await putLabelUnderManager(`agent:main:${CALLER}`);
    await start({ label: LABEL });
    askedOn("line-pool");
  });

  it("is none for a start during the call that names another pool, which is refused", async () => {
    const refused = await start({ poolId: "arc-pool" });
    expect(refused).toMatchObject({ status: "error", error: expect.stringContaining('"line-pool"') });
    expect(askAuto).not.toHaveBeenCalled();
  });

  it("is none for a start during the call that takes a position under another manager, which is refused", async () => {
    await putLabelUnderManager(CALLER);
    const refused = await start({ label: LABEL });
    expect(JSON.stringify(refused)).toContain("under another manager");
    expect(askAuto).not.toHaveBeenCalled();
  });

  it("is the project's for the same chat once the call has ended", async () => {
    hangUp();
    const started = await start();
    expect(started.status, started.error).toBe("accepted");
    askedOn("arc-pool");
  });

  it("is the starter's own for a chat that is not on the call", async () => {
    await putRow(STARTER, "main", { poolId: "lead-pool", poolAssignedBy: "operator" });
    const started = await start({}, STARTER);
    expect(started.status, started.error).toBe("accepted");
    askedOn("lead-pool");
    expect(rowOf(String(started.sessionKey), "planner")?.poolId).toBe("lead-pool");
  });

  it("is the pool a start outside a call names, when the project allows it", async () => {
    await putRow(STARTER, "main", { poolId: "lead-pool", poolAssignedBy: "operator" });
    const started = await start({ poolId: "arc-pool" }, STARTER);
    expect(started.status, started.error).toBe("accepted");
    askedOn("arc-pool");
  });
});

describe("Auto's question and the new chat are paid by one pool, however the starter's project is filed", () => {
  const PHONE = "voice:15550001111";
  /** A phone line's chat for one call, whose id its provider wrote with capitals. */
  const CAPITALS = "agent:main:voice:Call-AbC";
  /** `arc-pool` pays in `here`, `other-pool` in `elsewhere`, and `home-pool` in the Default Project. */
  type Filed = "here" | "elsewhere" | "default";
  let projects: Record<Filed, string>;

  type Case = {
    name: string;
    starter: string;
    /** The project under the key the starter runs under, and under its canonical one; left out, nothing is filed. */
    own?: Filed;
    canonical?: Filed;
    /** The call is on a phone line with a pool of its own. */
    onLine?: true;
    /** The project the start names. */
    named?: Filed;
    paidBy: string;
  };
  const cases: Case[] = [
    { name: "only under the key it runs under", starter: PHONE, own: "here", paidBy: "arc-pool" },
    { name: "only under its canonical key", starter: PHONE, canonical: "here", paidBy: "home-pool" },
    { name: "apart under the two", starter: PHONE, own: "here", canonical: "elsewhere", paidBy: "arc-pool" },
    { name: "nowhere", starter: PHONE, paidBy: "home-pool" },
    { name: "in one, with another named", starter: PHONE, own: "here", named: "elsewhere", paidBy: "other-pool" },
    { name: "on a line with a pool", starter: PHONE, own: "here", onLine: true, paidBy: "line-pool" },
    {
      name: "on a line with a pool, only under its canonical key",
      starter: PHONE,
      canonical: "here",
      onLine: true,
      paidBy: "line-pool",
    },
    {
      name: "on a line with a pool, with its own project named",
      starter: PHONE,
      own: "here",
      onLine: true,
      named: "here",
      paidBy: "line-pool",
    },
    {
      name: "on a line with a pool, with another project named",
      starter: PHONE,
      own: "here",
      onLine: true,
      named: "default",
      paidBy: "home-pool",
    },
    { name: "under a key with capitals", starter: CAPITALS, own: "here", paidBy: "arc-pool" },
    { name: "as an ordinary chat is", starter: STARTER, own: "here", paidBy: "arc-pool" },
  ];

  /** Starts the agent with Auto due, and answers the pool the question was paid from and the one the new chat is on. */
  async function poolsOfStart(starter: string, args: Record<string, unknown> = {}) {
    const started = await startOnArc("planner", { runOn: undefined, ...args }, starter);
    expect(started.status, started.error).toBe("accepted");
    expect(askAuto).toHaveBeenCalledTimes(1);
    const [{ poolScope }] = askAuto.mock.calls[0] as unknown as [{ poolScope: HarnessPoolScope }];
    const question = resolveActivePoolForContext({
      sessionPoolId: poolScope.sessionPoolId,
      sessionPoolAssignedBy: poolScope.sessionPoolAssignedBy,
      sessionPoolInheritedFromOperator: poolScope.sessionPoolInheritedFromOperator,
      agentId: "planner",
      projectId: poolScope.projectId,
    });
    const key = String(started.sessionKey);
    const chat = resolveActivePoolForContext({
      ...sessionRowPoolInput(rowOf(key, "planner")),
      agentId: "planner",
      projectId: getSessionProjectId(key),
    });
    return { question: question.poolId, chat: chat.poolId };
  }

  beforeEach(() => {
    askAuto.mockClear();
    for (const [id, name] of [
      ["home-pool", "Home Pool"],
      ["other-pool", "Other Pool"],
      ["line-pool", "Line Pool"],
    ]) {
      writePool(id, name, ["arc"]);
    }
    projects = { here: projectId, elsewhere: createProject({ name: "Elsewhere" }).id, default: DEFAULT_PROJECT_ID };
    updateProject(projects.elsewhere, { defaultPoolId: "other-pool", allowedPools: ["other-pool"] });
    updateProject(projects.default, { defaultPoolId: "home-pool", allowedPools: ["home-pool"] });
    linkEntity("agent", "planner", [projects.elsewhere, projects.default]);
  });

  it.each(cases)("$name", async ({ starter, own, canonical, onLine, named, paidBy }) => {
    await SessionStore.replace(resolveStorePath(cfg.session?.store, { agentId: "main" }), starter, {
      sessionId: "sid-caller",
      updatedAt: 1,
    });
    if (canonical) {
      setSessionProjectId(`agent:main:${starter}`, projects[canonical]);
    }
    if (own) {
      setSessionProjectId(starter, projects[own]);
    }
    const hangUp = onLine ? holdPhoneLineCall(starter, "line-pool") : undefined;
    try {
      const pools = await poolsOfStart(starter, named ? { project: projects[named] } : {});
      expect(pools).toEqual({ question: paidBy, chat: paidBy });
    } finally {
      hangUp?.();
    }
  });

  it("when a phone chat takes over a label under a manager that it started", async () => {
    const lead = "agent:main:subagent:lead";
    await putRow(PHONE, "main", {});
    await putRow(lead, "main", { spawnedBy: PHONE, poolId: "line-pool", poolAssignedBy: "operator" });
    await putRow("agent:planner:subagent:a2a-old", "planner", { spawnedBy: lead, label: "writer", status: "killed" });
    expect(await poolsOfStart(PHONE, { label: "writer" })).toEqual({ question: "line-pool", chat: "line-pool" });
  });

  it("for a starter given as a bare main, which the start spells out", async () => {
    expect(await poolsOfStart("main")).toEqual({ question: "arc-pool", chat: "arc-pool" });
  });
});

describe("a start on a coding harness that names an account pool", () => {
  const startOnClaude = (poolId?: string) =>
    startThroughHarnessDoor("coder-a", { runOn: "claude", ...(poolId ? { poolId } : {}) });

  beforeEach(() => {
    writePool("claude-pool", "Claude Pool", ["claude"]);
    writePool("other-pool", "Other Pool", ["claude"]);
    updateProject(projectId, { defaultPoolId: "claude-pool", allowedPools: ["claude-pool", "other-pool"] });
  });

  it("starts when that pool is the one that pays", async () => {
    for (const poolId of [undefined, "claude-pool", " Claude-Pool "]) {
      const { answer, spawned } = await startOnClaude(poolId);
      expect(answer.status, String(answer.error)).toBe("accepted");
      expect(spawned).toEqual(["claude"]);
    }
  });

  it("is refused, naming the pool that would pay, when that is another one", async () => {
    const { answer, spawned } = await startOnClaude("other-pool");
    expect(answer).toMatchObject({
      status: "error",
      error: expect.stringContaining('would run on account pool "Claude Pool", not on "other-pool"'),
    });
    expect(answer.error).toContain("Set the pool there, or leave poolId out");
    expect(spawned).toEqual([]);
  });

  it("is refused, saying so, when the pool that would pay can't be read", async () => {
    updateProject(projectId, { defaultPoolId: null, allowedPools: null });
    writeHarnessPoolValue("claude", { poolId: "", accounts: [] });
    const { answer, spawned } = await startOnClaude("other-pool");
    expect(answer).toMatchObject({ status: "error", error: expect.stringContaining("couldn't be read just now") });
    expect(answer.error).not.toContain("leave poolId out");
    expect(spawned).toEqual([]);
  });
});

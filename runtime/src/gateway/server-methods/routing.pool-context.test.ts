import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAuthProfileOrderForUse } from "../../agents/auth-profiles/order.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../../agents/routing/pool-fence-seen.js";
import { writeAccountPool, writeAgentPool } from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, setSessionProjectId, updateProject } from "../../projects/store.js";
import { routingHandlers } from "./routing.js";

/**
 * `routing.test` answers, beside the route, which pool is in force and why (`activePool`), what the chat stored
 * (`sessionPool`) and its project's policy (`projectPoolPolicy`), for the unified account pool chooser. These run
 * the real handler over real stores: the five tiers of the pool hierarchy each report their own source, the chat's
 * row comes from the lookup the handler reads, and a project the caller names serves a chat the runtime cannot
 * read one from. The catalogue is stubbed, as in `routing.simulate.test.ts`, so the handler does not build the real
 * one.
 */

const chats = vi.hoisted(() => new Map<string, Partial<SessionEntry>>());
const loadModelCatalog = vi.hoisted(() => vi.fn());

vi.mock("../../agents/model-catalog.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-catalog.runtime.js")>();
  return { ...actual, loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args) };
});

vi.mock("../session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionEntry: (sessionKey: string) => ({ entry: chats.get(sessionKey) }),
}));

type PoolRef = { id: string; name: string; source: string };

type PoolAnswer = {
  onArc?: { route: { primary?: unknown }; effort: Array<{ model: string }> };
  route: {
    primary?: unknown;
    poolId?: string;
    poolSource?: string;
    poolExists?: boolean;
    poolRefused?: true;
    poolStoreUnavailableFenced?: true;
  };
  activePool: PoolRef & {
    exists: boolean;
    payerSummary: string;
    storeUnavailableFenced?: true;
    inheritedFallback?: PoolRef;
  };
  sessionPool: { poolId: string; assignedBy?: string; coversChildren: boolean } | null;
  projectPoolPolicy: {
    projectId: string;
    projectName?: string;
    defaultPoolId?: string;
    allowedPools: string[];
    effectiveAllowedPools: string[];
  } | null;
};

type RespondCall = [boolean, unknown?, unknown?];

const KNOWN_A = "anthropic/claude-test-opus";
const CHAT_KEY = "agent:main:aa:pool-chat";

async function ask(context: Record<string, unknown>): Promise<PoolAnswer> {
  const respond = vi.fn();
  await routingHandlers["routing.test"]({
    params: { context },
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-1", method: "routing.test" },
    isWebchatConnect: () => false,
  });
  const [ok, payload] = respond.mock.calls[0] as RespondCall;
  expect(ok).toBe(true);
  return payload as PoolAnswer;
}

function seedPool(id: string, name: string): void {
  writeAccountPool({ id, name, isDefault: false, accountOrder: [], strategy: { kind: "inherit" } });
}

function chat(entry: Partial<SessionEntry>): void {
  chats.set(CHAT_KEY, { sessionId: "s1", updatedAt: 1, ...entry });
}

describe("routing.test's pool report", () => {
  let root: string;
  let prevStateDir: string | undefined;
  let prevAgentDir: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-pool-context-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    process.env.PLAYER_ONE_STATE_DIR = root;
    process.env.PLAYER_ONE_AGENT_DIR = path.join(root, "agent");
    fs.mkdirSync(process.env.PLAYER_ONE_AGENT_DIR, { recursive: true });
    clearRuntimeAuthProfileStoreSnapshots();
    chats.clear();
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
    flushRouterCaches();
    loadModelCatalog.mockReset();
    loadModelCatalog.mockResolvedValue([
      { provider: "anthropic", id: "claude-test-opus", contextWindow: 200_000, input: ["text"] },
    ]);
  });

  afterEach(() => {
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();
    for (const [name, prev] of [
      ["PLAYER_ONE_STATE_DIR", prevStateDir],
      ["PLAYER_ONE_AGENT_DIR", prevAgentDir],
    ] as const) {
      if (prev === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = prev;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reports the default tier on the route and in the answer, for a route that names a model", async () => {
    writeRoutingTable({ default: { models: [KNOWN_A] } });
    // Since #1000 no pool fails open on an empty connected set: a chain keeps a model only on a connected provider,
    // so the instance needs the model's provider (a core chat one) for this route to have a primary.
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");

    const answer = await ask({ agentId: "main" });

    // The arrangement took: a route with a model goes through the primary branch of the resolver.
    expect(answer.route.primary).toBeDefined();
    expect(answer.route).toMatchObject({ poolSource: "default", poolExists: true });
    expect(answer.activePool).toMatchObject({
      id: "default",
      name: "Default Pool",
      source: "default",
      exists: true,
      payerSummary: "Default Pool (instance default accounts)",
    });
    expect(answer.sessionPool).toBeNull();
    expect(answer.activePool).not.toHaveProperty("inheritedFallback");
  });

  it("reports the agent tier when the agent has its own pool", async () => {
    seedPool("g1", "G1");
    writeAgentPool("designer", "g1");

    const answer = await ask({ agentId: "designer" });

    expect(answer.activePool).toMatchObject({
      id: "g1",
      name: "G1",
      source: "agent",
      exists: true,
      payerSummary: "G1 (g1)",
    });
    expect(answer.route).toMatchObject({ poolId: "g1", poolSource: "agent", poolExists: true });
    expect(answer.sessionPool).toBeNull();
  });

  it("reports the project tier, and the project's policy, for a project the caller names", async () => {
    seedPool("g1", "G1");
    const project = createProject({ name: "Client X Work" });
    updateProject(project.id, { defaultPoolId: "g1" });

    const answer = await ask({ agentId: "main", projectId: project.id });

    expect(answer.activePool).toMatchObject({ id: "g1", source: "project", exists: true });
    // No list is set, so the project's chats may use only the project's own default pool freely.
    expect(answer.projectPoolPolicy).toEqual({
      projectId: project.id,
      projectName: "Client X Work",
      defaultPoolId: "g1",
      allowedPools: [],
      effectiveAllowedPools: ["g1"],
    });

    updateProject(project.id, { allowedPools: ["default"] });
    const listed = await ask({ agentId: "main", projectId: project.id });
    expect(listed.projectPoolPolicy).toMatchObject({
      allowedPools: ["default"],
      effectiveAllowedPools: ["default"],
    });
  });

  it("reports an explicit chat pool, who assigned it, and what the chat falls back to without it", async () => {
    seedPool("g1", "G1");
    chat({ poolId: "g1", poolAssignedBy: "operator" });

    const answer = await ask({ chatSessionKey: CHAT_KEY });

    expect(answer.activePool).toMatchObject({
      id: "g1",
      name: "G1",
      source: "session_explicit",
      exists: true,
      inheritedFallback: { id: "default", name: "Default Pool", source: "default" },
    });
    expect(answer.route).toMatchObject({ poolId: "g1", poolSource: "session_explicit" });
    expect(answer.sessionPool).toEqual({ poolId: "g1", assignedBy: "operator", coversChildren: true });
  });

  it("reports an inherited chat pool as inherited when allowed by the project, and the fallback follows the agent's own pool", async () => {
    seedPool("g1", "G1");
    seedPool("studio", "Studio");
    writeAgentPool("main", "studio");
    const project = createProject({ name: "Shared Project" });
    updateProject(project.id, { allowedPools: ["g1", "studio"] });
    setSessionProjectId(CHAT_KEY, project.id);
    chat({ poolId: "g1", poolAssignedBy: "inherited", poolCoversChildren: false });

    const answer = await ask({ chatSessionKey: CHAT_KEY });

    expect(answer.activePool).toMatchObject({
      id: "g1",
      source: "session_inherited",
      inheritedFallback: { id: "studio", name: "Studio", source: "agent" },
    });
    expect(answer.sessionPool).toEqual({ poolId: "g1", assignedBy: "inherited", coversChildren: false });
  });

  it("says a chat's pool does not exist when it was deleted, and does not read it as Default", async () => {
    chat({ poolId: "ghost", poolAssignedBy: "operator" });

    const answer = await ask({ chatSessionKey: CHAT_KEY });

    expect(answer.activePool).toMatchObject({ id: "ghost", source: "session_explicit", exists: false });
    expect(answer.route).toMatchObject({ poolSource: "session_explicit", poolExists: false });
    expect(answer.sessionPool).toMatchObject({ poolId: "ghost" });
    expect(answer.activePool).not.toHaveProperty("storeUnavailableFenced");
    expect(JSON.stringify(answer.route)).toContain("could not be found");
  });

  it("says a chat's named pool could not be read while the pool store is shut, and uses no account", async () => {
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:g1"],
      strategy: { kind: "inherit" },
    });
    chat({ poolId: "g1", poolAssignedBy: "operator" });
    // A folder where the database file should be: the store cannot be opened.
    const shut = path.join(root, "shut-routing-db");
    fs.mkdirSync(shut);
    setRoutingDbPathForTests(shut);
    flushRouterCaches();

    const answer = await ask({ chatSessionKey: CHAT_KEY });

    expect(answer.activePool).toMatchObject({
      id: "g1",
      source: "session_explicit",
      exists: false,
      storeUnavailableFenced: true,
    });
    expect(answer.route).toMatchObject({ poolExists: false, poolRefused: true, poolStoreUnavailableFenced: true });
    expect(answer.route.primary).toBeUndefined();
    expect(JSON.stringify(answer.route)).toContain(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
    expect(JSON.stringify(answer.route)).not.toContain("could not be found");
    const { order } = resolveAuthProfileOrderForUse({
      store: {
        version: 1,
        profiles: { "anthropic:g1": { type: "api_key", provider: "anthropic", key: "test-g1" } },
      },
      provider: "anthropic",
      poolId: answer.route.poolId,
      routableFor: "chat",
    });
    expect(order).toEqual([]);
  });

  it("has no session pool and no fallback for a chat that follows its agent", async () => {
    chat({});

    const answer = await ask({ chatSessionKey: CHAT_KEY });

    expect(answer.sessionPool).toBeNull();
    expect(answer.activePool).toMatchObject({ id: "default", source: "default" });
    expect(answer.activePool).not.toHaveProperty("inheritedFallback");
  });

  it("names the model a new chat will start on, and Arc's own once the chat runs there", async () => {
    const [onHarness, onArc] = ["claude-test-opus", "claude-test-sonnet"];
    loadModelCatalog.mockResolvedValue(
      [onHarness, onArc].map((id) => ({ provider: "anthropic", id, contextWindow: 200_000, input: ["text"] })),
    );
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    writeRoutingTable({
      rules: [
        {
          id: "agent-main",
          when: [{ provider: "agent", value: "main" }],
          use: { models: [`anthropic/${onHarness}[harness=claude]`, `anthropic/${onArc}`] },
        },
      ],
    });

    const open = await ask({ chatSessionKey: CHAT_KEY });
    expect(open.route.primary).toMatchObject({ model: onHarness });
    // Beside it, what the chat runs with Arc picked for it.
    expect(open.onArc?.route.primary).toMatchObject({ model: onArc });
    expect(open.onArc?.effort.map(({ model }) => model)).toEqual([`anthropic/${onArc}`]);
    chat({});
    const started = await ask({ chatSessionKey: CHAT_KEY });
    expect(started.route.primary).toMatchObject({ model: onArc });
    expect(started).not.toHaveProperty("onArc");
  });

  describe("a project the caller names", () => {
    it("serves a blank new chat, which has no session key to read a project from", async () => {
      seedPool("g1", "G1");
      const project = createProject({ name: "Client X Work" });
      updateProject(project.id, { allowedPools: ["default", "g1"], defaultPoolId: "g1" });

      const answer = await ask({ agentId: "main", projectId: ` ${project.id} ` });

      expect(answer.projectPoolPolicy).toMatchObject({
        projectId: project.id,
        projectName: "Client X Work",
        defaultPoolId: "g1",
        allowedPools: ["default", "g1"],
        effectiveAllowedPools: ["default", "g1"],
      });
      expect(answer.activePool).toMatchObject({ id: "g1", source: "project" });
    });

    it("also serves a chat key with no stored row yet", async () => {
      const project = createProject({ name: "Beta" });

      const answer = await ask({ chatSessionKey: "agent:main:aa:not-stored-yet", projectId: project.id });

      expect(answer.projectPoolPolicy).toMatchObject({ projectId: project.id, projectName: "Beta" });
    });

    it("gives a project that does not exist a null policy and no error", async () => {
      const answer = await ask({ agentId: "main", projectId: "no-such-project" });

      expect(answer.projectPoolPolicy).toBeNull();
      expect(answer.activePool).toMatchObject({ id: "default", source: "default" });
    });

    it("loses to the project the chat is filed in", async () => {
      const own = createProject({ name: "Own" });
      const other = createProject({ name: "Other" });
      setSessionProjectId(CHAT_KEY, own.id);
      chat({});

      const answer = await ask({ chatSessionKey: CHAT_KEY, projectId: other.id });

      expect(answer.projectPoolPolicy).toMatchObject({ projectId: own.id, projectName: "Own" });
    });

    it("loses to a stored chat that is on Default Project, even when the caller names another", async () => {
      const other = createProject({ name: "Other" });
      chat({});

      const answer = await ask({ chatSessionKey: CHAT_KEY, projectId: other.id });

      expect(answer.projectPoolPolicy?.projectId).not.toBe(other.id);
    });
  });
});

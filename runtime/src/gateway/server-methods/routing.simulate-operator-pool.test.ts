import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../../agents/routing/pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  listAccountPools,
  listAgentPools,
  writeAccountPool,
  writeAgentPool,
} from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, getProject, listProjects, setSessionProjectId, updateProject } from "../../projects/store.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

/**
 * Operator-only pool simulation in `routing.test`.
 *
 * Only the operator's direct chat UI (`isDirectOperatorChatConnection`) may
 * supply `context.poolId` on a pure simulation (neither `chatSessionKey` nor
 * `context.sessionId` present). Every other caller keeps having `poolId`
 * dropped exactly as before, chats always keep their own stored pool,
 * malformed/unknown/unreadable pools never fall back silently to Default Pool,
 * out-of-project pools report `needsConfirmation: true` and a plain-word
 * `confirmationNote`, and nothing is written to any store.
 */

const testState = vi.hoisted(() => ({
  chats: new Map<string, Partial<SessionEntry>>(),
  loadModelCatalog: vi.fn(),
  throwOnReadPool: false,
}));

vi.mock("../../agents/model-catalog.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-catalog.runtime.js")>();
  return { ...actual, loadModelCatalog: (...args: unknown[]) => testState.loadModelCatalog(...args) };
});

vi.mock("../session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionEntry: (sessionKey: string) => ({ entry: testState.chats.get(sessionKey) }),
}));

vi.mock("../../agents/routing/pools-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/routing/pools-store.js")>();
  return {
    ...actual,
    readAccountPool: (poolId: string) => {
      if (testState.throwOnReadPool) {
        throw new Error("routing store unreadable");
      }
      return actual.readAccountPool(poolId);
    },
  };
});

const { routingHandlers, sanitizeContext } = await import("./routing.js");
const { withOperatorSimulatedPool } = await import("./routing-pool-context.js");

type SimulateResponse = {
  ok: boolean;
  payload?: {
    route: {
      primary?: { provider: string; model: string };
      fallbacks: string[];
      source: string;
      poolId?: string;
      poolName?: string;
      poolSource?: string;
      poolExists?: boolean;
      poolRefused?: true;
      reason?: string;
    };
    activePool: {
      id: string;
      name: string;
      source: string;
      exists: boolean;
      payerSummary: string;
      needsConfirmation?: true;
      confirmationNote?: string;
      simulationNote?: string;
      storeUnavailableFenced?: true;
    };
    sessionPool: { poolId: string; assignedBy?: string; coversChildren: boolean } | null;
    projectPoolPolicy: {
      projectId: string;
      projectName?: string;
      defaultPoolId?: string;
      allowedPools: string[];
      effectiveAllowedPools: string[];
    } | null;
    reason?: string;
  };
  error?: { code?: string; message?: string };
};

const DIRECT_OPERATOR_UI_CLIENT: GatewayClient = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
    client: {
      id: GATEWAY_CLIENT_IDS.CONTROL_UI,
      displayName: "Admin UI",
      version: "1.0.0",
      platform: "web",
      mode: GATEWAY_CLIENT_MODES.UI,
    },
  },
} as GatewayClient;

const OWNER_MINTED_APP_CLIENT: GatewayClient = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
    client: {
      id: GATEWAY_CLIENT_IDS.APP,
      displayName: "Installed App",
      version: "1.0.0",
      platform: "web",
      mode: GATEWAY_CLIENT_MODES.APP,
    },
  },
  internal: {
    app: {
      source: "arc",
      name: "installed-app",
      scopeProjectId: "default",
      credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- synthetic test mark
      mintedByOwner: true,
    },
  },
} as unknown as GatewayClient;

const OTHER_APP_CLIENT: GatewayClient = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE],
    client: {
      id: GATEWAY_CLIENT_IDS.CONTROL_UI,
      displayName: "Other App",
      version: "1.0.0",
      platform: "web",
      mode: GATEWAY_CLIENT_MODES.UI,
    },
  },
  internal: {
    app: {
      source: "arc",
      name: "other-app",
      scopeProjectId: "default",
      credential: `appcred_${"b".repeat(32)}`, // secret-scan-ok -- synthetic test mark
      mintedByOwner: false,
    },
  },
} as unknown as GatewayClient;

const PLAIN_API_KEY_CLIENT: GatewayClient = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE],
    client: {
      id: GATEWAY_CLIENT_IDS.CONTROL_UI,
      displayName: "Harness Key",
      version: "1.0.0",
      platform: "node",
      mode: GATEWAY_CLIENT_MODES.UI,
    },
  },
  internal: {
    apiKeyCaller: {
      keyId: "ak_plain",
      contactId: "c_plain",
      displayName: "Plain Key",
      scopes: ["mcp.chat"],
      allowedMethods: new Set(["routing.test"]),
    },
  },
} as unknown as GatewayClient;

const OWNER_API_KEY_CLIENT: GatewayClient = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
    client: {
      id: GATEWAY_CLIENT_IDS.CONTROL_UI,
      displayName: "Owner Key",
      version: "1.0.0",
      platform: "node",
      mode: GATEWAY_CLIENT_MODES.UI,
    },
  },
  internal: {
    apiKeyCaller: {
      keyId: "ak_owner",
      contactId: "c_owner",
      displayName: "Owner Key",
      scopes: ["mcp.chat", "mcp.owner"],
      allowedMethods: new Set(["routing.test"]),
    },
  },
} as unknown as GatewayClient;

const SOFTWARE_PLATFORM_CALLER_CLIENT: GatewayClient = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE],
    client: {
      id: GATEWAY_CLIENT_IDS.CONTROL_UI,
      displayName: "Platform Software",
      version: "1.0.0",
      platform: "web",
      mode: GATEWAY_CLIENT_MODES.UI,
    },
  },
  internal: {
    platformCaller: {
      actor: "software:test-app",
      expiresAtMs: Date.now() + 60_000,
      checkMethod: async () => ({ ok: true as const }),
      end: () => {},
    },
  },
} as unknown as GatewayClient;

const LOOPBACK_AGENT_TOOL_CLIENT: GatewayClient = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
    client: {
      id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
      displayName: "agent",
      version: "1.0.0",
      platform: "node",
      mode: GATEWAY_CLIENT_MODES.BACKEND,
    },
  },
} as GatewayClient;

const CLI_CLIENT: GatewayClient = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
    client: {
      id: GATEWAY_CLIENT_IDS.CLI,
      displayName: "CLI",
      version: "1.0.0",
      platform: "linux",
      mode: GATEWAY_CLIENT_MODES.CLI,
    },
  },
} as GatewayClient;

const LOCAL_CAPABILITY_CLIENT: GatewayClient = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
    client: {
      id: GATEWAY_CLIENT_IDS.CONTROL_UI,
      displayName: "Local Capability",
      version: "1.0.0",
      platform: "node",
      mode: GATEWAY_CLIENT_MODES.UI,
    },
  },
  internal: {
    localRuntimeCapability: {
      capabilityId: "cap_1",
      allowedMethods: new Set(["routing.test"]),
    },
  },
} as unknown as GatewayClient;

async function callRoutingTest(
  context: Record<string, unknown>,
  client: GatewayClient | null,
): Promise<SimulateResponse> {
  const respond = vi.fn();
  await routingHandlers["routing.test"]({
    params: { context },
    respond: respond as never,
    context: {} as never,
    client,
    req: { type: "req", id: "req-sim", method: "routing.test" },
    isWebchatConnect: () => false,
  });
  const [ok, payload, error] = respond.mock.calls[0] as [
    boolean,
    SimulateResponse["payload"],
    SimulateResponse["error"],
  ];
  return { ok, payload, error };
}

describe("routing.test operator-only simulated pool", () => {
  let root: string;
  let prevStateDir: string | undefined;
  let prevAgentDir: string | undefined;
  let restrictedProjectId: string;

  function snapshotStores() {
    return {
      pools: listAccountPools(),
      agentPools: listAgentPools(),
      projects: listProjects().map((p) => ({
        id: p.id,
        defaultPoolId: p.defaultPoolId,
        allowedPools: p.allowedPools,
      })),
      chats: new Map(testState.chats),
    };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-sim-operator-pool-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    process.env.PLAYER_ONE_STATE_DIR = root;
    process.env.PLAYER_ONE_AGENT_DIR = path.join(root, "agent");
    fs.mkdirSync(process.env.PLAYER_ONE_AGENT_DIR, { recursive: true });

    testState.chats.clear();
    testState.throwOnReadPool = false;
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
    flushRouterCaches();

    // Seed three distinct providers + accounts, one per pool, so the resolved
    // route's primary model proves which pool actually ran.
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "google", type: "google", enabled: true, discovery: false }, "operator");

    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "anthropic:default": { type: "api_key", provider: "anthropic", key: "k-default" },
          "openai:studio": { type: "api_key", provider: "openai", key: "k-studio" },
          "google:outside": { type: "api_key", provider: "google", key: "k-outside" },
        },
      },
      process.env.PLAYER_ONE_AGENT_DIR,
    );
    clearRuntimeAuthProfileStoreSnapshots();

    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:default"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: ["openai:studio"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "outside-pool",
      name: "Outside Pool",
      isDefault: false,
      accountOrder: ["google:outside"],
      strategy: { kind: "inherit" },
    });

    writeRoutingTable({
      providerOrder: ["anthropic", "openai", "google"],
      default: { models: ["anthropic/claude-test", "openai/gpt-test", "google/gemini-test"] },
      rules: [],
    });

    const project = createProject({ name: "Studio Project" });
    updateProject(project.id, { defaultPoolId: "studio", allowedPools: ["studio"] });
    restrictedProjectId = project.id;

    testState.loadModelCatalog.mockReset();
    testState.loadModelCatalog.mockResolvedValue([
      { provider: "anthropic", id: "claude-test", contextWindow: 200_000, input: ["text"] },
      { provider: "openai", id: "gpt-test", contextWindow: 200_000, input: ["text"] },
      { provider: "google", id: "gemini-test", contextWindow: 200_000, input: ["text"] },
    ]);
    flushRouterCaches();
  });

  afterEach(() => {
    testState.throwOnReadPool = false;
    closeRoutingStore();
    closeProvidersStore();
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

  it("honors context.poolId for the operator's direct UI on a pure simulation inside the project's allowed pools without writing anything", async () => {
    const before = snapshotStores();

    const res = await callRoutingTest(
      { agentId: "main", projectId: restrictedProjectId, surface: "ui", poolId: "studio" },
      DIRECT_OPERATOR_UI_CLIENT,
    );

    expect(res.ok).toBe(true);
    expect(res.payload?.route).toMatchObject({
      primary: { provider: "openai", model: "gpt-test" },
      poolId: "studio",
      poolName: "Studio Pool",
      poolSource: "session_explicit",
      poolExists: true,
    });
    expect(res.payload?.activePool).toMatchObject({
      id: "studio",
      name: "Studio Pool",
      source: "session_explicit",
      exists: true,
    });
    expect(res.payload?.activePool.needsConfirmation).toBeUndefined();
    expect(res.payload?.activePool.confirmationNote).toBeUndefined();
    expect(res.payload?.activePool.simulationNote).toBe(
      "Simulation only; picking this pool for a real chat checks project permissions again when applied.",
    );
    expect(res.payload?.sessionPool).toBeNull();
    expect(snapshotStores()).toEqual(before);
  });

  it("honors an operator-simulated pool outside the named project's allowed pools and reports needsConfirmation with a plain confirmationNote", async () => {
    const before = snapshotStores();

    const res = await callRoutingTest(
      { agentId: "main", projectId: restrictedProjectId, surface: "ui", poolId: "outside-pool" },
      DIRECT_OPERATOR_UI_CLIENT,
    );

    expect(res.ok).toBe(true);
    expect(res.payload?.route).toMatchObject({
      primary: { provider: "google", model: "gemini-test" },
      poolId: "outside-pool",
      poolName: "Outside Pool",
      poolSource: "session_explicit",
      poolExists: true,
    });
    expect(res.payload?.activePool).toMatchObject({
      id: "outside-pool",
      name: "Outside Pool",
      source: "session_explicit",
      exists: true,
      needsConfirmation: true,
    });
    expect(res.payload?.activePool.confirmationNote).toBeDefined();
    expect(res.payload?.activePool.confirmationNote).toContain("Outside Pool");
    expect(res.payload?.activePool.confirmationNote).toContain("Studio Project");
    expect(res.payload?.activePool.confirmationNote).toContain("studio");
    expect(res.payload?.activePool.confirmationNote).toMatch(/confirm/i);
    expect(res.payload?.activePool.simulationNote).toBe(
      "Simulation only; picking this pool for a real chat checks project permissions again when applied.",
    );
    expect(res.payload?.sessionPool).toBeNull();
    expect(snapshotStores()).toEqual(before);
  });

  it("keeps sanitizeContext dropping poolId, resolvedPool, and session pool provenance", () => {
    const sanitized = sanitizeContext({
      agentId: "main",
      projectId: restrictedProjectId,
      poolId: "outside-pool",
      resolvedPool: { poolId: "outside-pool", source: "session_explicit" },
      sessionPoolAssignedBy: "operator",
      sessionPoolInheritedFromOperator: true,
    }) as Record<string, unknown>;
    expect(sanitized.poolId).toBeUndefined();
    expect(sanitized.resolvedPool).toBeUndefined();
    expect(sanitized.sessionPoolAssignedBy).toBeUndefined();
    expect(sanitized.sessionPoolInheritedFromOperator).toBeUndefined();
  });

  it("withOperatorSimulatedPool sets only poolId and sessionPoolAssignedBy='operator' and treats blank poolId as unset", () => {
    const base = { agentId: "main", projectId: restrictedProjectId };
    const applied = withOperatorSimulatedPool({
      context: base,
      rawPoolId: "  Outside-Pool  ",
      hasChatSession: false,
      client: DIRECT_OPERATOR_UI_CLIENT,
    });
    expect(applied).toEqual({
      ok: true,
      applied: true,
      context: {
        agentId: "main",
        projectId: restrictedProjectId,
        poolId: "outside-pool",
        sessionPoolAssignedBy: "operator",
      },
    });
    if (applied.ok) {
      expect(applied.context.resolvedPool).toBeUndefined();
      expect(applied.context.sessionPoolInheritedFromOperator).toBeUndefined();
    }

    for (const empty of [undefined, null, "", "   "]) {
      const untouched = withOperatorSimulatedPool({
        context: base,
        rawPoolId: empty,
        hasChatSession: false,
        client: DIRECT_OPERATOR_UI_CLIENT,
      });
      expect(untouched).toEqual({ ok: true, applied: false, context: base });
    }
  });

  it("honors simulating Default Pool when outside a project's allowed pools and reports needsConfirmation", async () => {
    const before = snapshotStores();

    const res = await callRoutingTest(
      { agentId: "main", projectId: restrictedProjectId, surface: "ui", poolId: "default" },
      DIRECT_OPERATOR_UI_CLIENT,
    );

    expect(res.ok).toBe(true);
    expect(res.payload?.route).toMatchObject({
      primary: { provider: "anthropic", model: "claude-test" },
      poolId: "default",
      poolSource: "session_explicit",
      poolExists: true,
    });
    expect(res.payload?.activePool).toMatchObject({
      id: "default",
      name: "Default Pool",
      source: "session_explicit",
      exists: true,
      needsConfirmation: true,
    });
    expect(res.payload?.activePool.confirmationNote).toContain("Default Pool");
    expect(res.payload?.activePool.confirmationNote).toContain("Studio Project");
    expect(res.payload?.activePool.confirmationNote).toContain("studio");
    expect(snapshotStores()).toEqual(before);
  });

  describe("drops context.poolId for every non-direct-operator caller", () => {
    const nonOperatorCases: Array<[string, GatewayClient | null]> = [
      ["owner-minted Arc app", OWNER_MINTED_APP_CLIENT],
      ["non-owner Arc app", OTHER_APP_CLIENT],
      ["plain API key", PLAIN_API_KEY_CLIENT],
      ["owner API key (mcp.owner)", OWNER_API_KEY_CLIENT],
      ["software platform caller", SOFTWARE_PLATFORM_CALLER_CLIENT],
      ["loopback agent tool / backend client", LOOPBACK_AGENT_TOOL_CLIENT],
      ["local runtime capability", LOCAL_CAPABILITY_CLIENT],
      ["CLI client", CLI_CLIENT],
      ["null client", null],
    ];

    for (const [label, client] of nonOperatorCases) {
      it(`drops poolId for ${label}`, async () => {
        const before = snapshotStores();

        const res = await callRoutingTest(
          { agentId: "main", projectId: restrictedProjectId, surface: "ui", poolId: "outside-pool" },
          client,
        );

        expect(res.ok).toBe(true);
        // Project's own default pool ("studio") wins; caller's "outside-pool" is dropped.
        expect(res.payload?.route).toMatchObject({
          primary: { provider: "openai", model: "gpt-test" },
          poolId: "studio",
          poolSource: "project",
        });
        expect(res.payload?.activePool).toMatchObject({
          id: "studio",
          source: "project",
        });
        expect(res.payload?.activePool.needsConfirmation).toBeUndefined();
        expect(res.payload?.activePool.confirmationNote).toBeUndefined();
        expect(snapshotStores()).toEqual(before);
      });
    }
  });

  describe("ignores context.poolId whenever a chat session is named", () => {
    it("ignores caller poolId when chatSessionKey is present, keeping the chat's own pool", async () => {
      const chatKey = "agent:main:aa:existing-chat";
      setSessionProjectId(chatKey, restrictedProjectId);
      testState.chats.set(chatKey, {
        sessionId: "s-chat-1",
        updatedAt: 1,
        poolId: "studio",
        poolAssignedBy: "operator",
      });
      const before = snapshotStores();

      const res = await callRoutingTest({ chatSessionKey: chatKey, poolId: "outside-pool" }, DIRECT_OPERATOR_UI_CLIENT);

      expect(res.ok).toBe(true);
      expect(res.payload?.route).toMatchObject({
        primary: { provider: "openai", model: "gpt-test" },
        poolId: "studio",
        poolSource: "session_explicit",
      });
      expect(res.payload?.activePool.id).toBe("studio");
      expect(res.payload?.activePool.needsConfirmation).toBeUndefined();
      expect(res.payload?.activePool.confirmationNote).toBeUndefined();
      expect(snapshotStores()).toEqual(before);
    });

    it("ignores caller poolId when context.sessionId is present (plain or job simulation)", async () => {
      const chatKey = "agent:main:aa:job-chat";
      writeAgentPool("worker", "studio");
      testState.chats.set(chatKey, {
        sessionId: "s-chat-2",
        updatedAt: 1,
        modelProvider: "openai",
        model: "gpt-test",
      });
      const before = snapshotStores();

      const plainWithSessionId = await callRoutingTest(
        {
          agentId: "worker",
          sessionId: chatKey,
          projectId: restrictedProjectId,
          poolId: "outside-pool",
        },
        DIRECT_OPERATOR_UI_CLIENT,
      );
      expect(plainWithSessionId.ok).toBe(true);
      expect(plainWithSessionId.payload?.route).toMatchObject({
        primary: { provider: "openai", model: "gpt-test" },
        poolId: "studio",
        poolSource: "agent",
      });
      expect(plainWithSessionId.payload?.activePool.id).toBe("studio");
      expect(plainWithSessionId.payload?.activePool.needsConfirmation).toBeUndefined();

      const jobWithSessionId = await callRoutingTest(
        {
          agentId: "worker",
          sessionId: chatKey,
          projectId: restrictedProjectId,
          need: "fast",
          poolId: "outside-pool",
        },
        DIRECT_OPERATOR_UI_CLIENT,
      );
      expect(jobWithSessionId.ok).toBe(true);
      expect(jobWithSessionId.payload?.activePool.id).toBe("studio");
      expect(jobWithSessionId.payload?.activePool.source).toBe("agent");
      expect(jobWithSessionId.payload?.activePool.needsConfirmation).toBeUndefined();
      expect(snapshotStores()).toEqual(before);
    });
  });

  describe("fails closed on malformed, unknown, or unreadable pools without falling back to Default Pool", () => {
    it("refuses a malformed poolId from the operator's screen with INVALID_REQUEST", async () => {
      const before = snapshotStores();

      for (const badPool of ["not valid!", "../escape", 123, { id: "studio" }]) {
        const res = await callRoutingTest(
          { agentId: "main", projectId: restrictedProjectId, poolId: badPool },
          DIRECT_OPERATOR_UI_CLIENT,
        );
        expect(res.ok, `badPool=${JSON.stringify(badPool)}`).toBe(false);
        expect(res.error?.code).toBe("INVALID_REQUEST");
        expect(res.error?.message).toMatch(/invalid poolId/i);
      }

      expect(snapshotStores()).toEqual(before);
    });

    it("returns a plain fail-closed refusal for an unknown pool id and never falls back to Default Pool", async () => {
      const before = snapshotStores();

      const res = await callRoutingTest(
        { agentId: "main", projectId: restrictedProjectId, poolId: "ghost-pool" },
        DIRECT_OPERATOR_UI_CLIENT,
      );

      expect(res.ok).toBe(true);
      expect(res.payload?.route).toMatchObject({
        source: "none",
        poolId: "ghost-pool",
        poolSource: "session_explicit",
        poolExists: false,
        poolRefused: true,
      });
      expect(res.payload?.route.primary).toBeUndefined();
      expect(res.payload?.reason).toMatch(/could not be found/i);
      expect(res.payload?.activePool).toMatchObject({
        id: "ghost-pool",
        source: "session_explicit",
        exists: false,
      });
      expect(res.payload?.activePool.needsConfirmation).toBeUndefined();
      expect(res.payload?.activePool.confirmationNote).toBeUndefined();
      expect(snapshotStores()).toEqual(before);
    });

    it("returns a plain fail-closed refusal when the pool store cannot be read and never falls back to Default Pool", async () => {
      const beforeProject = getProject(restrictedProjectId);
      testState.throwOnReadPool = true;

      const res = await callRoutingTest(
        { agentId: "main", projectId: restrictedProjectId, poolId: "studio" },
        DIRECT_OPERATOR_UI_CLIENT,
      );

      testState.throwOnReadPool = false;

      expect(res.ok).toBe(true);
      expect(res.payload?.route).toMatchObject({
        source: "none",
        poolSource: "session_explicit",
        poolExists: false,
        poolRefused: true,
      });
      expect(res.payload?.route.primary).toBeUndefined();
      expect(res.payload?.reason).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
      expect(res.payload?.activePool.exists).toBe(false);
      expect(res.payload?.activePool.needsConfirmation).toBeUndefined();
      expect(res.payload?.activePool.confirmationNote).toBeUndefined();
      expect(getProject(restrictedProjectId)).toEqual(beforeProject);
    });
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { AccountPool } from "../../agents/routing/pools-store.js";
import type { ResolvedRoute } from "../../agents/routing/router.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { GatewayRequestContext } from "./types.js";

const state = vi.hoisted(() => ({
  stored: {} as Record<string, SessionEntry>,
  updates: 0,
  route: {
    primary: { provider: "anthropic", model: "claude-opus-5-5" },
    fallbacks: [],
    source: "rule",
    matchedRuleId: "agent-manager",
    poolId: "team-pool",
    poolName: "Team Pool",
    routeDecision: {
      source: "rule",
      label: "Agent model rule",
      effectiveModel: { provider: "anthropic", model: "claude-opus-5-5", label: "Claude Opus 5.5" },
    },
  } as ResolvedRoute,
  pools: {
    default: {
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
    },
    "team-pool": {
      id: "team-pool",
      name: "Team Pool",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a5"],
      strategy: { kind: "inherit" },
    },
  } as Record<string, AccountPool>,
  authStore: {
    version: 1,
    profiles: {
      "anthropic:via:cliproxy:a5": {
        type: "api_key",
        provider: "anthropic",
        key: "router-key",
        accountKind: "subscription",
        servedModels: ["claude-fable-5-2", "claude-opus-5-5"],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a5/",
          ref: "auth-a5",
          label: "CLIProxyAPI",
        },
      },
      "cliproxy:default": {
        type: "api_key",
        provider: "cliproxy",
        key: "router-key",
      },
    },
  } as AuthProfileStore,
  activeRunId: null as string | null,
}));

vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  loadSessionEntry: (key: string) => ({
    cfg: { session: { mainKey: "main" } },
    storePath: "/tmp/activity-session-switch/sessions.json",
    entry: state.stored[key] ? structuredClone(state.stored[key]) : undefined,
    canonicalKey: key,
  }),
}));

vi.mock("../../config/sessions/store.runtime.js", () => ({
  updateSessionStoreEntry: async (params: {
    sessionKey: string;
    update: (entry: SessionEntry) => Promise<Partial<SessionEntry> | null>;
  }) => {
    const current = state.stored[params.sessionKey];
    const patch = await params.update(current);
    if (patch) {
      state.updates += 1;
      state.stored[params.sessionKey] = { ...current, ...patch };
    }
    return state.stored[params.sessionKey];
  },
  mutateSessionStoreEntry: async (params: {
    sessionKey: string;
    mutate: (entry: SessionEntry | undefined) => SessionEntry | undefined;
  }) => {
    const next = params.mutate(state.stored[params.sessionKey]);
    if (next) {
      state.updates += 1;
      state.stored[params.sessionKey] = next;
    }
    return state.stored[params.sessionKey];
  },
}));

vi.mock("../../agents/routing/router.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/routing/router.js")>()),
  resolveRoute: () => state.route,
}));

vi.mock("../../agents/routing/pools-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/routing/pools-store.js")>()),
  readAccountPool: (poolId: string) => state.pools[poolId],
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => state.authStore,
}));

vi.mock("../../agents/providers/virtual-account-adapter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/virtual-account-adapter.js")>()),
  getVirtualAccountAdapter: (adapterId: string) =>
    adapterId === "cliproxy" ? { connectionHealth: () => ({ healthy: true }) } : undefined,
}));

vi.mock("../../agents/providers/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/store.js")>()),
  readProviders: () => [
    { id: "anthropic", enabled: true },
    { id: "cliproxy", enabled: true },
  ],
}));

vi.mock("../../agents/routing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/routing/store.js")>()),
  readOperatorIgnoredModelKeys: () => new Set<string>(),
  readModelSwitches: () => ({ allowed: [], blocked: [], off: [] }),
  readRoutingTable: () => ({
    rules: [{ id: "agent-manager", when: [{ provider: "agent", value: "manager" }] }],
    providerOrder: ["anthropic"],
  }),
}));

const { chatHandlers, resolveChatActivitySnapshot } = await import("./chat.js");

function makeContext(): GatewayRequestContext {
  const controllers = new Map<string, { sessionKey: string }>();
  if (state.activeRunId) {
    controllers.set(state.activeRunId, { sessionKey: "agent:manager:subagent:a2a-plan" });
  }
  return {
    chatAbortControllers: controllers,
    loadGatewayModelCatalog: async () => [
      { provider: "anthropic", id: "claude-fable-5-2", name: "Claude Fable 5.2" },
      { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

beforeEach(() => {
  state.stored = {};
  state.updates = 0;
  state.activeRunId = null;
  state.pools["team-pool"] = {
    id: "team-pool",
    name: "Team Pool",
    isDefault: false,
    accountOrder: ["anthropic:via:cliproxy:a5"],
    strategy: { kind: "inherit" },
  };
});

describe("chat.activity session view model preserves operator pin", () => {
  it("reports the operator-pinned model with source 'you' on a non-default-pool chat and after killed -> running", async () => {
    const key = "agent:manager:subagent:a2a-plan";
    state.stored[key] = {
      sessionId: "sess-plan",
      updatedAt: 1,
      sessionFile: "/tmp/activity-session-switch/none.jsonl",
      playerOneSessionVersion: 1,
      providerOverride: "anthropic",
      modelOverride: "claude-fable-5-2",
      status: "killed",
      haltedAt: 1000,
    } as SessionEntry;

    // Killed state: opening chat.activity must report the operator pin, not the agent rule, and write nothing.
    const killedSnapshot = await resolveChatActivitySnapshot(key, makeContext());
    expect(killedSnapshot.providerOverride).toBe("anthropic");
    expect(killedSnapshot.modelOverride).toBe("claude-fable-5-2");
    expect(killedSnapshot.modelChosenBy).toEqual({ by: "you" });
    expect(killedSnapshot.routeDecision).toMatchObject({
      source: "session_pin",
      label: "Pinned by you",
      effectiveModel: {
        provider: "anthropic",
        model: "claude-fable-5-2",
        label: "Claude Fable 5.2",
      },
    });
    expect(killedSnapshot.repinNotice).toBeUndefined();

    // Revived killed -> running (operator sent a turn): still reports Fable 5.2 with source 'you'.
    state.activeRunId = "run-revived";
    state.stored[key] = {
      ...state.stored[key],
      status: "running",
      haltedAt: undefined,
      model: "claude-fable-5-2",
      modelProvider: "anthropic",
    } as SessionEntry;

    const runningSnapshot = await resolveChatActivitySnapshot(key, makeContext());
    expect(runningSnapshot.status).toBe("running");
    expect(runningSnapshot.providerOverride).toBe("anthropic");
    expect(runningSnapshot.modelOverride).toBe("claude-fable-5-2");
    expect(runningSnapshot.modelChosenBy).toEqual({ by: "you" });
    expect(runningSnapshot.routeDecision).toMatchObject({
      source: "session_pin",
      label: "Pinned by you",
      effectiveModel: {
        provider: "anthropic",
        model: "claude-fable-5-2",
        label: "Claude Fable 5.2",
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(state.stored[key].providerOverride).toBe("anthropic");
    expect(state.stored[key].modelOverride).toBe("claude-fable-5-2");
    expect(state.updates).toBe(0);
  });

  it("never persists a lazy repin to the session store during a chat.activity read, uses a stable notice timestamp, and does not label the move session_pin", async () => {
    const key = "agent:manager:subagent:a2a-plan";
    // Even if the pool no longer contains the pinned model's account, reading chat.activity
    // must not overwrite the stored pin on disk (only a turn may re-pin).
    state.pools["team-pool"] = {
      id: "team-pool",
      name: "Team Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    };
    state.stored[key] = {
      sessionId: "sess-plan",
      updatedAt: 1234,
      sessionFile: "/tmp/activity-session-switch/none.jsonl",
      playerOneSessionVersion: 1,
      providerOverride: "anthropic",
      modelOverride: "claude-fable-5-2",
    } as SessionEntry;

    const first = await resolveChatActivitySnapshot(key, makeContext());
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await resolveChatActivitySnapshot(key, makeContext());
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(state.stored[key].providerOverride).toBe("anthropic");
    expect(state.stored[key].modelOverride).toBe("claude-fable-5-2");
    expect(state.updates).toBe(0);
    // Notice timestamp stays stable across reads so a dismissed banner does not re-appear.
    expect(first.repinNotice).toMatchObject({
      oldModel: "anthropic/claude-fable-5-2",
      newModel: "anthropic/claude-opus-5-5",
      at: 1234,
    });
    expect(second.repinNotice?.at).toBe(first.repinNotice?.at);
    // A system repin onto the fallback route must not be labeled as an operator session_pin.
    expect(first.routeDecision?.source).not.toBe("session_pin");
    expect(first.routeDecision).toMatchObject({
      source: "rule",
      label: "Agent model rule",
      effectiveModel: {
        provider: "anthropic",
        model: "claude-opus-5-5",
      },
    });
    expect(first.modelChosenBy).toBeNull();
  });

  it("splits a combined provider/model pin when providerOverride is omitted", async () => {
    const key = "agent:manager:subagent:a2a-plan";
    state.stored[key] = {
      sessionId: "sess-plan",
      updatedAt: 1,
      sessionFile: "/tmp/activity-session-switch/none.jsonl",
      playerOneSessionVersion: 1,
      modelOverride: "anthropic/claude-fable-5-2",
    } as SessionEntry;

    const snapshot = await resolveChatActivitySnapshot(key, makeContext());
    expect(snapshot.providerOverride).toBe("anthropic");
    expect(snapshot.modelOverride).toBe("claude-fable-5-2");
    expect(snapshot.modelChosenBy).toEqual({ by: "you" });
    expect(snapshot.routeDecision?.source).toBe("session_pin");
  });

  it("chat.history also evaluates the session pool and never writes a lazy repin", async () => {
    const key = "agent:manager:subagent:a2a-plan";
    state.stored[key] = {
      sessionId: "sess-plan",
      updatedAt: 1,
      sessionFile: "/tmp/activity-session-switch/none.jsonl",
      playerOneSessionVersion: 1,
      providerOverride: "anthropic",
      modelOverride: "claude-fable-5-2",
    } as SessionEntry;

    let response: { ok: boolean; payload?: Record<string, unknown> } | undefined;
    await chatHandlers["chat.history"]({
      params: { sessionKey: key },
      respond: (ok: boolean, payload?: unknown) => {
        response = { ok, payload: payload as Record<string, unknown> };
      },
      context: makeContext(),
    } as unknown as Parameters<(typeof chatHandlers)["chat.history"]>[0]);

    expect(response?.ok).toBe(true);
    expect(response?.payload?.providerOverride).toBe("anthropic");
    expect(response?.payload?.modelOverride).toBe("claude-fable-5-2");
    expect(response?.payload?.modelChosenBy).toEqual({ by: "you" });
    expect(response?.payload?.routeDecision).toMatchObject({
      source: "session_pin",
      label: "Pinned by you",
      effectiveModel: {
        provider: "anthropic",
        model: "claude-fable-5-2",
        label: "Claude Fable 5.2",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(state.updates).toBe(0);
  });

  it("chat.history never persists a lazy repin when the pool is emptied and keeps the notice stable", async () => {
    const key = "agent:manager:subagent:a2a-plan";
    state.pools["team-pool"] = {
      id: "team-pool",
      name: "Team Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    };
    state.stored[key] = {
      sessionId: "sess-plan",
      updatedAt: 5678,
      sessionFile: "/tmp/activity-session-switch/none.jsonl",
      playerOneSessionVersion: 1,
      providerOverride: "anthropic",
      modelOverride: "claude-fable-5-2",
    } as SessionEntry;

    let response: { ok: boolean; payload?: Record<string, unknown> } | undefined;
    await chatHandlers["chat.history"]({
      params: { sessionKey: key },
      respond: (ok: boolean, payload?: unknown) => {
        response = { ok, payload: payload as Record<string, unknown> };
      },
      context: makeContext(),
    } as unknown as Parameters<(typeof chatHandlers)["chat.history"]>[0]);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(response?.ok).toBe(true);
    expect(state.stored[key].providerOverride).toBe("anthropic");
    expect(state.stored[key].modelOverride).toBe("claude-fable-5-2");
    expect(state.updates).toBe(0);
    expect(response?.payload?.repinNotice).toMatchObject({
      oldModel: "anthropic/claude-fable-5-2",
      newModel: "anthropic/claude-opus-5-5",
      at: 5678,
    });
    expect((response?.payload?.routeDecision as { source?: string } | undefined)?.source).toBe("rule");
    expect(response?.payload?.modelChosenBy).toBeNull();
  });
});

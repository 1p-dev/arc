import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { PRODUCT_NAME } from "../canon/product-name.js";

const loadSessionStoreMock = vi.fn();
const updateSessionStoreMock = vi.fn();
const callGatewayMock = vi.fn();
const loadCombinedSessionStoreForGatewayMock = vi.fn();
/**
 * The loopback gateway `session_status` now writes its model pin through.
 *
 * It used to write `modelOverride` into the store itself, which is why this
 * file watched `updateSessionStore` for the pin. It goes through
 * `sessions.patch` -- the one pin writer -- so the pin is what the fake
 * gateway is ASKED, and the store write is the gateway's business, not this
 * tool's. Mocked the way `models-tool.test.ts` mocks the same seam.
 */
const loopbackRequestMock = vi.fn();

const createMockConfig = () => ({
  session: { mainKey: "main", scope: "per-sender" },
  agents: {
    defaults: {
      model: { primary: "openai/gpt-5.4" },
      models: {},
    },
  },
  tools: {
    agentToAgent: { enabled: false },
  },
});

let mockConfig: Record<string, unknown> = createMockConfig();

vi.mock("../config/sessions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions.js")>();
  return {
    ...actual,
    loadSessionStore: (storePath: string) => loadSessionStoreMock(storePath),
    updateSessionStore: async (
      storePath: string,
      mutator: (store: Record<string, unknown>) => Promise<void> | void,
    ) => {
      const store = loadSessionStoreMock(storePath) as Record<string, unknown>;
      await mutator(store);
      updateSessionStoreMock(storePath, store);
      return store;
    },
    resolveStorePath: (_store: string | undefined, opts?: { agentId?: string }) =>
      opts?.agentId === "support" ? "/tmp/support/sessions.json" : "/tmp/main/sessions.json",
    // #727: session_status resolves through point queries now, not a whole-store
    // read. Both are derived from the SAME `loadSessionStoreMock`, so every test
    // still describes a store by its contents and the assertions about whether a
    // store was read at all keep meaning what they meant.
    getManySessionEntries: (storePath: string, keys: readonly string[]) => {
      const store = (loadSessionStoreMock(storePath) ?? {}) as Record<string, unknown>;
      return new Map(keys.filter((key) => store[key]).map((key) => [key, store[key]]));
    },
    findSessionEntriesBySessionId: (
      targets: ReadonlyArray<{ agentId: string; storePath: string }>,
      sessionId: string,
    ) => {
      // One row per session key. Most tests here set ONE store and return it for
      // every path, so walking the targets without de-duplicating would hand the
      // resolver the same session twice and make every lookup read as an
      // ambiguous duplicate.
      const bySessionKey = new Map<string, unknown>();
      for (const target of targets) {
        const store = (loadSessionStoreMock(target.storePath) ?? {}) as Record<string, { sessionId?: string }>;
        for (const [sessionKey, entry] of Object.entries(store)) {
          if (entry?.sessionId === sessionId && !bySessionKey.has(sessionKey)) {
            bySessionKey.set(sessionKey, { agentId: target.agentId, storePath: target.storePath, sessionKey, entry });
          }
        }
      }
      return [...bySessionKey.values()];
    },
  };
});

vi.mock("../gateway/call.js", async () => ({
  ...(await vi.importActual("../gateway/call.js")),
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

vi.mock("../gateway/loopback/client.js", () => ({
  // Enumerated rather than spread: the real module's graph is heavy and every
  // export this tool's graph binds is stubbed here.
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => loopbackRequestMock(method, params),
    }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

vi.mock("../gateway/session-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../gateway/session-utils.js")>();
  return {
    ...actual,
    resolveGatewaySessionStoreTargets: (cfg: unknown) => {
      loadCombinedSessionStoreForGatewayMock(cfg);
      return [
        { agentId: "main", storePath: "/tmp/main/sessions.json" },
        { agentId: "support", storePath: "/tmp/support/sessions.json" },
      ];
    },
  };
});

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => mockConfig,
  };
});

vi.mock("../agents/model-catalog.js", async () => ({
  ...(await vi.importActual("../agents/model-catalog.js")),
  loadModelCatalog: async () => [
    {
      provider: "anthropic",
      id: "claude-sonnet-4-6",
      name: "Claude Sonnet 4.6",
      contextWindow: 200000,
    },
    {
      provider: "openai",
      id: "gpt-5.4",
      name: "GPT-5.4",
      contextWindow: 400000,
    },
  ],
}));

// Spread the actual module: a wholesale factory drops every export it does not
// list, and this one hid markAuthProfileFailure from anything sharing the graph.
// Steerable per test: an empty store unless a test names accounts; the stand-in reader sees the same store.
// `realLabel` lets a test read the label through the real display function (the account's email included).
const authStoreMock = vi.hoisted(() => ({ profiles: {} as Record<string, unknown>, realLabel: false }));
vi.mock("../agents/auth-profiles.js", async () => {
  const actual = await vi.importActual<typeof import("../agents/auth-profiles.js")>("../agents/auth-profiles.js");
  return {
    ...actual,
    ensureAuthProfileStore: () => ({ profiles: authStoreMock.profiles }),
    resolveAuthProfileDisplayLabel: (params: Parameters<typeof actual.resolveAuthProfileDisplayLabel>[0]) =>
      authStoreMock.realLabel
        ? actual.resolveAuthProfileDisplayLabel(params)
        : Object.keys(authStoreMock.profiles).length > 0
          ? params.profileId
          : undefined,
    resolveAuthProfileOrder: () => [],
  };
});
vi.mock("./auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/store.js")>()),
  loadAuthProfileStore: () => ({ version: 1, profiles: authStoreMock.profiles }),
}));

vi.mock("../agents/model-auth.js", async () => ({
  ...(await vi.importActual("../agents/model-auth.js")),
  resolveEnvApiKey: () => null,
  resolveUsableCustomProviderApiKey: () => null,
  resolveModelAuthMode: () => "api-key",
}));

// Steerable per test: no usage provider unless a test names one.
const usageProviderIdMock = vi.hoisted(() => vi.fn((_provider?: string): string | undefined => undefined));
const usageProvidersMock = vi.hoisted(() => vi.fn((): unknown[] => []));
vi.mock("../infra/provider-usage.js", async () => ({
  ...(await vi.importActual("../infra/provider-usage.js")),
  resolveUsageProviderId: (provider?: string) => usageProviderIdMock(provider),
  loadProviderUsageSummary: async () => ({
    updatedAt: Date.now(),
    providers: usageProvidersMock(),
  }),
  formatUsageSummaryLine: () => null,
}));

// The operator-zone rule's two inputs: `jailbot` is a sandboxed agent, and a
// key under `agent:main:a2a:` is a chat another instance started.
vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => agentId === "jailbot",
}));
vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey?.startsWith("agent:main:a2a:") ? { context: null } : null,
}));

import "./test-helpers/fast-core-tools.js";
import { registerOperatorCardFacts, resetOperatorCardFactsForTests } from "../infra/operator-card-facts.js";
import { resetOperatorTimeZoneForTests } from "../infra/operator-time-zone.js";
import { createPlayerOneTools } from "./player-one-tools.js";
import { setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import { flushRouterCaches } from "./routing/router.js";
import { closeRoutingStore, writeRoutingTable } from "./routing/store.js";

/**
 * What the real `sessions.patch` does to the entry, in the three lines this
 * suite needs: a provider/model reference becomes the pair of overrides, `null`
 * clears them, and `initiatedBy` is stamped beside them.
 */
function fakeSessionsPatch(method: string, params: Record<string, unknown>) {
  if (method !== "sessions.patch") {
    return {};
  }
  const store = loadSessionStoreMock("/tmp/main/sessions.json") as Record<string, Record<string, unknown>>;
  const key = typeof params.key === "string" ? params.key : "";
  const entry: Record<string, unknown> = { ...store[key] };
  if (params.model === null) {
    delete entry.modelOverride;
    delete entry.providerOverride;
    delete entry.authProfileOverride;
    delete entry.modelInitiatedBy;
  } else if (typeof params.model === "string") {
    const slash = params.model.indexOf("/");
    if (slash > 0) {
      entry.providerOverride = params.model.slice(0, slash);
      entry.modelOverride = params.model.slice(slash + 1);
    } else {
      entry.modelOverride = params.model;
    }
    if (typeof params.initiatedBy === "string") {
      entry.modelInitiatedBy = params.initiatedBy;
    }
  }
  return { ok: true, key, entry };
}

function patchRequests() {
  return loopbackRequestMock.mock.calls.filter(([method]) => method === "sessions.patch");
}

function resetSessionStore(store: Record<string, unknown>) {
  loadSessionStoreMock.mockClear();
  updateSessionStoreMock.mockClear();
  callGatewayMock.mockClear();
  loadCombinedSessionStoreForGatewayMock.mockClear();
  loopbackRequestMock.mockReset();
  loopbackRequestMock.mockImplementation(fakeSessionsPatch);
  loadSessionStoreMock.mockReturnValue(store);
  loadCombinedSessionStoreForGatewayMock.mockReturnValue({
    storePath: "(multiple)",
    store,
  });
  callGatewayMock.mockResolvedValue({});
  mockConfig = createMockConfig();
}

function installSandboxedSessionStatusConfig() {
  mockConfig = {
    session: { mainKey: "main", scope: "per-sender" },
    tools: {
      sessions: { visibility: "all" },
      agentToAgent: { enabled: true, allow: ["*"] },
    },
    agents: {
      defaults: {
        model: { primary: "openai/gpt-5.4" },
        models: {},
        sandbox: { sessionToolsVisibility: "spawned" },
      },
    },
  };
}

function mockSpawnedSessionList(resolveSessions: (spawnedBy: string | undefined) => Array<Record<string, unknown>>) {
  callGatewayMock.mockImplementation(async (opts: unknown) => {
    const request = opts as { method?: string; params?: Record<string, unknown> };
    if (request.method === "sessions.list") {
      return { sessions: resolveSessions(request.params?.spawnedBy as string | undefined) };
    }
    return {};
  });
}

function expectSpawnedSessionLookupCalls(spawnedBy: string) {
  const expectedCall = {
    method: "sessions.list",
    params: {
      includeGlobal: false,
      includeUnknown: false,
      limit: 500,
      spawnedBy,
    },
  };
  expect(callGatewayMock).toHaveBeenCalledTimes(2);
  expect(callGatewayMock).toHaveBeenNthCalledWith(1, expectedCall);
  expect(callGatewayMock).toHaveBeenNthCalledWith(2, expectedCall);
}

function getSessionStatusTool(agentSessionKey = "main", options?: { sandboxed?: boolean }) {
  const tool = createPlayerOneTools({
    agentSessionKey,
    sandboxed: options?.sandboxed,
  }).find((candidate) => candidate.name === "oc_session_status");
  expect(tool).toBeDefined();
  if (!tool) {
    throw new Error("missing session_status tool");
  }
  return tool;
}

describe("session_status tool", () => {
  it("returns a status card for the current session", async () => {
    resetSessionStore({
      main: {
        sessionId: "s1",
        updatedAt: 10,
      },
    });

    const tool = getSessionStatusTool();

    const result = await tool.execute("call1", {});
    const details = result.details as { ok?: boolean; statusText?: string };
    expect(details.ok).toBe(true);
    expect(details.statusText).toContain(PRODUCT_NAME);
    expect(details.statusText).toContain("🧠 Model:");
    expect(details.statusText).not.toContain("OAuth/token status");
  });

  it("errors for unknown session keys", async () => {
    resetSessionStore({
      main: { sessionId: "s1", updatedAt: 10 },
    });

    const tool = getSessionStatusTool();

    await expect(tool.execute("call2", { sessionKey: "nope" })).rejects.toThrow("Unknown sessionId");
    expect(updateSessionStoreMock).not.toHaveBeenCalled();
  });

  it("resolves sessionKey=current to the requester session", async () => {
    resetSessionStore({
      main: {
        sessionId: "s1",
        updatedAt: 10,
      },
    });

    const tool = getSessionStatusTool();

    const result = await tool.execute("call-current", { sessionKey: "current" });
    const details = result.details as { ok?: boolean; sessionKey?: string };
    expect(details.ok).toBe(true);
    expect(details.sessionKey).toBe("main");
  });

  it("resolves sessionKey=current to the requester agent session", async () => {
    loadSessionStoreMock.mockClear();
    updateSessionStoreMock.mockClear();
    callGatewayMock.mockClear();
    loadCombinedSessionStoreForGatewayMock.mockClear();
    const stores = new Map<string, Record<string, unknown>>([
      [
        "/tmp/main/sessions.json",
        {
          "agent:main:main": { sessionId: "s-main", updatedAt: 10 },
        },
      ],
      [
        "/tmp/support/sessions.json",
        {
          main: { sessionId: "s-support", updatedAt: 20 },
        },
      ],
    ]);
    loadSessionStoreMock.mockImplementation((storePath: string) => {
      return stores.get(storePath) ?? {};
    });
    loadCombinedSessionStoreForGatewayMock.mockReturnValue({
      storePath: "(multiple)",
      store: Object.fromEntries([...stores.values()].flatMap((s) => Object.entries(s))),
    });

    const tool = getSessionStatusTool("agent:support:main");

    // "current" resolves to the support agent's own session via the "main" alias.
    const result = await tool.execute("call-current-child", { sessionKey: "current" });
    const details = result.details as { ok?: boolean; sessionKey?: string };
    expect(details.ok).toBe(true);
    expect(details.sessionKey).toBe("main");
  });

  it("prefers a literal current session key in session_status", async () => {
    resetSessionStore({
      main: {
        sessionId: "s-main",
        updatedAt: 10,
      },
      "agent:main:current": {
        sessionId: "s-current",
        updatedAt: 20,
      },
    });

    const tool = getSessionStatusTool();

    const result = await tool.execute("call-current-literal-key", { sessionKey: "current" });
    const details = result.details as { ok?: boolean; sessionKey?: string };
    expect(details.ok).toBe(true);
    expect(details.sessionKey).toBe("agent:main:current");
  });

  it("resolves a literal current sessionId in session_status", async () => {
    resetSessionStore({
      main: {
        sessionId: "s-main",
        updatedAt: 10,
      },
      "agent:main:other": {
        sessionId: "current",
        updatedAt: 20,
      },
    });

    const tool = getSessionStatusTool();

    const result = await tool.execute("call-current-literal-id", { sessionKey: "current" });
    const details = result.details as { ok?: boolean; sessionKey?: string };
    expect(details.ok).toBe(true);
    expect(details.sessionKey).toBe("agent:main:other");
  });

  it("keeps sessionKey=current bound to the requester subagent session", async () => {
    resetSessionStore({
      "agent:main:main": {
        sessionId: "s-parent",
        updatedAt: 10,
      },
      "agent:main:subagent:child": {
        sessionId: "s-child",
        updatedAt: 20,
        providerOverride: "openai",
        modelOverride: "gpt-5.4",
      },
    });

    const tool = getSessionStatusTool("agent:main:subagent:child");

    const result = await tool.execute("call-current-subagent", {
      sessionKey: "current",
      model: "anthropic/claude-sonnet-4-6",
    });
    const details = result.details as { ok?: boolean; sessionKey?: string };
    expect(details.ok).toBe(true);
    expect(details.sessionKey).toBe("agent:main:subagent:child");
    // The ONE pin writer, on the session the tool resolved, with the actor
    // stamped: #331, and the same call `models(action=switch)` makes. The tool
    // no longer writes the store itself, so the store write is not the proof.
    expect(patchRequests()).toEqual([
      [
        "sessions.patch",
        {
          key: "agent:main:subagent:child",
          initiatedBy: "agent",
          model: "anthropic/claude-sonnet-4-6",
        },
      ],
    ]);
    expect(updateSessionStoreMock).not.toHaveBeenCalled();
  });

  it("resolves sessionId inputs", async () => {
    const sessionId = "sess-main";
    resetSessionStore({
      "agent:main:main": {
        sessionId,
        updatedAt: 10,
      },
    });

    const tool = getSessionStatusTool();

    const result = await tool.execute("call3", { sessionKey: sessionId });
    const details = result.details as { ok?: boolean; sessionKey?: string };
    expect(details.ok).toBe(true);
    expect(details.sessionKey).toBe("agent:main:main");
  });

  it("resolves duplicate sessionId inputs deterministically", async () => {
    resetSessionStore({
      "agent:main:main": {
        sessionId: "current",
        updatedAt: 10,
      },
      "agent:main:other": {
        sessionId: "run-dup",
        updatedAt: 999,
      },
      "agent:main:acp:run-dup": {
        sessionId: "run-dup",
        updatedAt: 100,
      },
    });

    const tool = getSessionStatusTool();

    const result = await tool.execute("call-dup", { sessionKey: "run-dup" });
    const details = result.details as { ok?: boolean; sessionKey?: string };
    expect(details.ok).toBe(true);
    expect(details.sessionKey).toBe("agent:main:acp:run-dup");
  });

  it("uses non-standard session keys without sessionId resolution", async () => {
    resetSessionStore({
      "temp:slug-generator": {
        sessionId: "sess-temp",
        updatedAt: 10,
      },
    });

    const tool = getSessionStatusTool();

    const result = await tool.execute("call4", { sessionKey: "temp:slug-generator" });
    const details = result.details as { ok?: boolean; sessionKey?: string };
    expect(details.ok).toBe(true);
    expect(details.sessionKey).toBe("temp:slug-generator");
  });

  it("blocks cross-agent session_status without agent-to-agent access", async () => {
    resetSessionStore({
      "agent:other:main": {
        sessionId: "s2",
        updatedAt: 10,
      },
    });

    const tool = getSessionStatusTool("agent:main:main");

    await expect(tool.execute("call5", { sessionKey: "agent:other:main" })).rejects.toThrow(
      "Agent-to-agent status is disabled",
    );
  });

  it("blocks sandboxed child session_status access outside its tree before store lookup", async () => {
    resetSessionStore({
      "agent:main:subagent:child": {
        sessionId: "s-child",
        updatedAt: 20,
      },
      "agent:main:main": {
        sessionId: "s-parent",
        updatedAt: 10,
      },
    });
    installSandboxedSessionStatusConfig();
    mockSpawnedSessionList(() => []);

    const tool = getSessionStatusTool("agent:main:subagent:child", {
      sandboxed: true,
    });
    const expectedError = "Session status visibility is restricted to the current session tree";

    await expect(
      tool.execute("call6", {
        sessionKey: "agent:main:main",
        model: "anthropic/claude-sonnet-4-6",
      }),
    ).rejects.toThrow(expectedError);

    await expect(
      tool.execute("call7", {
        sessionKey: "agent:main:subagent:missing",
      }),
    ).rejects.toThrow(expectedError);

    expect(loadSessionStoreMock).not.toHaveBeenCalled();
    expect(updateSessionStoreMock).not.toHaveBeenCalled();
    // The visibility guard runs before the pin, so no patch was even attempted.
    expect(patchRequests()).toEqual([]);
    expectSpawnedSessionLookupCalls("agent:main:subagent:child");
  });

  it("keeps legacy main requester keys for sandboxed session tree checks", async () => {
    resetSessionStore({
      "agent:main:main": {
        sessionId: "s-main",
        updatedAt: 10,
      },
      "agent:main:subagent:child": {
        sessionId: "s-child",
        updatedAt: 20,
      },
    });
    installSandboxedSessionStatusConfig();
    mockSpawnedSessionList((spawnedBy) => (spawnedBy === "main" ? [{ key: "agent:main:subagent:child" }] : []));

    const tool = getSessionStatusTool("main", {
      sandboxed: true,
    });

    const mainResult = await tool.execute("call8", {});
    const mainDetails = mainResult.details as { ok?: boolean; sessionKey?: string };
    expect(mainDetails.ok).toBe(true);
    expect(mainDetails.sessionKey).toBe("agent:main:main");

    const childResult = await tool.execute("call9", {
      sessionKey: "agent:main:subagent:child",
    });
    const childDetails = childResult.details as { ok?: boolean; sessionKey?: string };
    expect(childDetails.ok).toBe(true);
    expect(childDetails.sessionKey).toBe("agent:main:subagent:child");

    // The guard queries the canonical requester key AND the legacy spellings,
    // because old stores record children under bare "main". The legacy lookup
    // is the one this test exists to keep.
    const spawnedByQueries = callGatewayMock.mock.calls
      .map((call) => (call[0] as { params?: { spawnedBy?: string } }).params?.spawnedBy)
      .filter((value): value is string => typeof value === "string");
    expect(spawnedByQueries).toContain("main");
    expect(spawnedByQueries).toContain("agent:main:main");
  });

  it("scopes bare session keys to the requester agent", async () => {
    loadSessionStoreMock.mockClear();
    updateSessionStoreMock.mockClear();
    const stores = new Map<string, Record<string, unknown>>([
      [
        "/tmp/main/sessions.json",
        {
          "agent:main:main": { sessionId: "s-main", updatedAt: 10 },
        },
      ],
      [
        "/tmp/support/sessions.json",
        {
          main: { sessionId: "s-support", updatedAt: 20 },
        },
      ],
    ]);
    loadSessionStoreMock.mockImplementation((storePath: string) => {
      return stores.get(storePath) ?? {};
    });
    updateSessionStoreMock.mockImplementation((_storePath: string, store: Record<string, unknown>) => {
      // Keep map in sync for resolveSessionEntry fallbacks if needed.
      if (_storePath) {
        stores.set(_storePath, store);
      }
    });

    const tool = getSessionStatusTool("agent:support:main");

    const result = await tool.execute("call6", { sessionKey: "main" });
    const details = result.details as { ok?: boolean; sessionKey?: string };
    expect(details.ok).toBe(true);
    expect(details.sessionKey).toBe("main");
  });

  it("resets per-session model override via model=default", async () => {
    resetSessionStore({
      main: {
        sessionId: "s1",
        updatedAt: 10,
        providerOverride: "anthropic",
        modelOverride: "claude-sonnet-4-6",
        authProfileOverride: "p1",
      },
    });

    const tool = getSessionStatusTool();

    const result = await tool.execute("call3", { model: "default" });
    // `default` is a CLEAR, and the gateway reads a null setting as the reset:
    // the tool must not invent its own reset semantics beside the one writer.
    expect(patchRequests()).toEqual([["sessions.patch", { key: "main", initiatedBy: "agent", model: null }]]);
    const details = result.details as { changedModel?: boolean };
    expect(details.changedModel).toBe(true);
  });

  it("relays a refused pin instead of reporting a switch that never happened", async () => {
    resetSessionStore({
      main: {
        sessionId: "s1",
        updatedAt: 10,
        providerOverride: "openai",
        modelOverride: "gpt-5.4",
      },
    });
    // The refusal rides the RESULT, which is exactly the shape a caller that
    // only watches for a throw would sail past (#488 and the agent-catalogue
    // arm beside it).
    loopbackRequestMock.mockImplementation((method: string) =>
      method === "sessions.patch"
        ? {
            modelRefused: {
              candidate: "anthropic/claude-imaginary-9",
              message:
                "Model \"anthropic/claude-imaginary-9\" is not in this instance's model catalogue, so the agent's pin was refused rather than substituted. Use models(action=list) to pick one that is.",
            },
          }
        : {},
    );

    const tool = getSessionStatusTool();

    await expect(tool.execute("call-refused", { model: "anthropic/claude-imaginary-9" })).rejects.toThrow(
      /claude-imaginary-9/,
    );
    expect(updateSessionStoreMock).not.toHaveBeenCalled();
  });
});

describe("session_status: the time it reports", () => {
  // The card's zone (Pacific/Auckland), the host's (America/Chicago) and UTC
  // all differ, so no case can pass by printing the wrong one.
  const previousTz = process.env.TZ;
  // 2025-01-02T03:04Z: Thu 4:04 PM in Auckland, Wed 9:04 PM in Chicago.
  const NOW = Date.UTC(2025, 0, 2, 3, 4);
  const AUCKLAND_LINE = /🕒 Time: Thursday, January 2nd, 2025 \u2014 (?:4:04 PM|16:04) \(Pacific\/Auckland\)/;
  const UTC_LINE = /🕒 Time: Thursday, January 2nd, 2025 \u2014 (?:3:04 AM|03:04) \(UTC\)/;

  beforeEach(() => {
    process.env.TZ = "America/Chicago";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    resetOperatorCardFactsForTests();
    resetOperatorTimeZoneForTests();
    registerOperatorCardFacts(() => ({ timezone: "Pacific/Auckland" }));
  });

  afterEach(() => {
    vi.useRealTimers();
    resetOperatorCardFactsForTests();
    resetOperatorTimeZoneForTests();
    usageProviderIdMock.mockReset();
    usageProviderIdMock.mockReturnValue(undefined);
    usageProvidersMock.mockReset();
    usageProvidersMock.mockReturnValue([]);
    if (previousTz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = previousTz;
    }
  });

  /** `config` is laid over the store reset's fresh config (the reset replaces it). */
  async function statusTextFor(sessionKey: string, config?: Record<string, unknown>): Promise<string> {
    resetSessionStore({ [sessionKey]: { sessionId: `s-${sessionKey}`, updatedAt: 10 } });
    if (config) {
      mockConfig = { ...mockConfig, ...config };
    }
    const result = await getSessionStatusTool(sessionKey).execute("call-time", {});
    return (result.details as { statusText?: string }).statusText ?? "";
  }

  it("is in the operator's zone, named, for the operator's own agent, never the host's", async () => {
    const text = await statusTextFor("agent:main:main");
    expect(text).not.toMatch(/Wednesday|America\/Chicago/);
    expect(text).toMatch(AUCKLAND_LINE);
  });

  it("stays UTC for a sandboxed agent and in a chat another instance started", async () => {
    expect(await statusTextFor("agent:jailbot:main")).toMatch(UTC_LINE);
    expect(await statusTextFor("agent:main:a2a:abc123")).toMatch(UTC_LINE);
  });

  it("is UTC, not the host's zone, when the operator's zone is not known", async () => {
    resetOperatorCardFactsForTests();
    expect(await statusTextFor("agent:main:main")).toMatch(UTC_LINE);
  });

  it("dates a usage reset in the same zone", async () => {
    // The usage line belongs to the session's model, here the router's default
    // (no model is written in code): route one.
    const routed = realCatalogue.recommended("openai");
    const providersDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-status-providers-"));
    setProvidersDbPathForTests(path.join(providersDir, "providers.db"));
    upsertProvider({ id: routed.provider, type: routed.provider, enabled: true, discovery: false }, "operator");
    writeRoutingTable({ default: { models: [routed.ref] } });
    flushRouterCaches();
    const connected = {};
    onTestFinished(() => {
      setProvidersDbPathForTests(null);
      closeRoutingStore();
      flushRouterCaches();
      fs.rmSync(providersDir, { recursive: true, force: true });
    });
    // 2025-01-12T11:30Z: already the 13th in Auckland, still the 12th in UTC and Chicago.
    usageProviderIdMock.mockReturnValue("openai");
    usageProvidersMock.mockReturnValue([
      {
        provider: "openai",
        displayName: "OpenAI",
        windows: [{ label: "Week", usedPercent: 25, resetAt: Date.UTC(2025, 0, 12, 11, 30) }],
      },
    ]);
    expect(await statusTextFor("agent:main:main", connected)).toContain("Week 75% left ⏱Jan 13");
    expect(await statusTextFor("agent:jailbot:main", connected)).toContain("Week 75% left ⏱Jan 12");
  });
});

describe("session_status for a sandboxed caller", () => {
  const UUID_ID = "anthropic:5eed0001-7e57-4a11-8b0b-c0ffee000001";

  it("leaves out an account id that may name the person, and shows the owner the real id", async () => {
    authStoreMock.profiles = { [UUID_ID]: { type: "oauth", provider: "anthropic" } };
    try {
      const store = {
        "agent:main:main": {
          sessionId: "s-main",
          updatedAt: 10,
          providerOverride: "anthropic",
          modelOverride: "claude-sonnet-4-6",
          authProfileOverride: UUID_ID,
        },
      };
      resetSessionStore(store);
      const plain = JSON.stringify(await getSessionStatusTool("agent:main:main").execute("call-a", {}));
      expect(plain).toContain(UUID_ID);

      resetSessionStore(store);
      installSandboxedSessionStatusConfig();
      mockSpawnedSessionList(() => []);
      const sandboxed = JSON.stringify(
        await getSessionStatusTool("agent:main:main", { sandboxed: true }).execute("call-b", {}),
      );
      expect(sandboxed).not.toContain("5eed0001");
      expect(sandboxed).toContain("Account: shown in the web chat");
    } finally {
      authStoreMock.profiles = {};
    }
  });

  it("shows a sandboxed caller no account email from the real label, and the owner the label as before", async () => {
    authStoreMock.profiles = {
      [UUID_ID]: { type: "oauth", provider: "anthropic", email: "alex@example.com" }, // pii-ok: fake address
    };
    authStoreMock.realLabel = true;
    try {
      const store = {
        "agent:main:main": {
          sessionId: "s-main",
          updatedAt: 10,
          providerOverride: "anthropic",
          modelOverride: "claude-sonnet-4-6",
          authProfileOverride: UUID_ID,
        },
      };
      resetSessionStore(store);
      const plain = JSON.stringify(await getSessionStatusTool("agent:main:main").execute("call-a", {}));
      expect(plain).toContain(`${UUID_ID} (alex@example.com)`); // pii-ok: fake address

      resetSessionStore(store);
      installSandboxedSessionStatusConfig();
      mockSpawnedSessionList(() => []);
      const sandboxed = JSON.stringify(
        await getSessionStatusTool("agent:main:main", { sandboxed: true }).execute("call-b", {}),
      );
      for (const secret of ["alex", "example.com", "5eed0001"]) {
        expect(sandboxed).not.toContain(secret);
      }
      expect(sandboxed).toContain("Account: shown in the web chat");
    } finally {
      authStoreMock.profiles = {};
      authStoreMock.realLabel = false;
    }
  });
});

/**
 * Which account compacts a chat on a `<router>/<model>` the operator picked: the one its turns run on. The account
 * order and the pool are the real ones; only the stored accounts and the chat's row stand in.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import type { SessionTurnPlace } from "./pi-embedded-runner/run/session-turn-place.js";

const state = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as unknown,
  entry: undefined as unknown,
}));
const runEmbeddedPiAgent = vi.hoisted(() => vi.fn());
// Off for every other case: the vendor then allows moves between its accounts, as its real catalogue file does.
const oneAccountVendor = vi.hoisted(() => ({ id: undefined as string | undefined }));

vi.mock("../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) => {
      const account = actual.curatedProviderAccount(provider);
      return provider === oneAccountVendor.id ? { ...account, noAccountRotation: true as const } : account;
    },
  };
});

vi.mock("./auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles.js")>()),
  ensureAuthProfileStore: () => state.store,
}));
vi.mock("./auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => state.store,
}));
vi.mock("./pi-embedded.js", () => ({ runEmbeddedPiAgent, isEmbeddedPiRunActive: () => false }));
vi.mock("./pi-embedded-runner/run/session-turn-place.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pi-embedded-runner/run/session-turn-place.js")>()),
  readSessionTurnPlace: () => PLACE,
}));
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => ({}),
}));
vi.mock("../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions.js")>()),
  getSessionEntry: () => state.entry,
}));

const { resolveCompactionAccount } = await import("./compaction-account.js");
const { runCompactOnlyTurn } = await import("./compaction-request.js");
const { clearVirtualAccountAdaptersForTests, registerVirtualAccountAdapter } =
  await import("./providers/virtual-account-adapter.js");
const { writeAccountPool } = await import("./routing/pools-store.js");
const { closeRoutingStore, setRoutingDbPathForTests } = await import("./routing/store.js");

const SESSION_KEY = "agent:main:chat:router";
const CONNECTION = "cliproxy:default";
const FIRST = "anthropic:via:cliproxy:a1";
const SECOND = "anthropic:via:cliproxy:a2";
const DIRECT = "anthropic:direct";
const SYNCED_MODEL = "claude-opus-5-5";
const ROUTER_ONLY_MODEL = "router-only-model";

const PLACE: SessionTurnPlace = {
  sessionKeys: [SESSION_KEY],
  sessionId: "s-1",
  agentId: "main",
  sessionFile: "/state/agents/main/sessions/s-1.jsonl",
  workspaceDir: "/workspaces/main",
  workspaceDirs: ["/workspaces/main"],
  agentDir: "/state/agents/main/agent",
};

const syncedAccount = (prefix: string) => ({
  type: "api_key",
  provider: "anthropic",
  key: "fixture-router-key", // secret-scan-ok: inert fixture
  accountKind: "subscription",
  servedModels: [SYNCED_MODEL],
  servedKinds: ["chat"],
  via: { adapter: "cliproxy", connectionProfileId: CONNECTION, prefix, ref: `ref-${prefix}`, label: "CLIProxyAPI" },
});

function accounts(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [CONNECTION]: { type: "api_key", provider: "cliproxy", key: "fixture-router-key" }, // secret-scan-ok: inert fixture
      [FIRST]: syncedAccount("a1"),
      [SECOND]: syncedAccount("a2"),
      [DIRECT]: { type: "api_key", provider: "anthropic", key: "fixture-direct-key" }, // secret-scan-ok: inert fixture
    },
    ...extra,
  } as unknown as AuthProfileStore;
}

function chat(model: string, extra: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: "s-1", updatedAt: 1, providerOverride: "cliproxy", modelOverride: model, ...extra };
}

function pool(accountOrder: string[]) {
  writeAccountPool({
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder,
    strategy: { kind: "inherit" },
  });
}

function decide(entry: SessionEntry, model: string, personsOwnChat = true) {
  return resolveCompactionAccount({
    cfg: {},
    entry,
    provider: "cliproxy",
    modelId: model,
    agentDir: PLACE.agentDir,
    personsOwnChat,
  });
}

describe("the account that compacts a chat on a router model the operator picked", () => {
  let dir = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-router-pick-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
    clearVirtualAccountAdaptersForTests();
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic" as never, displayName: "Anthropic", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: CONNECTION },
      }),
      connectionHealth: () => ({ healthy: true }),
    });
    state.store = accounts();
    pool([FIRST, SECOND, DIRECT]);
    runEmbeddedPiAgent.mockReset().mockResolvedValue({ compactOnly: { compacted: true } });
  });

  afterEach(() => {
    oneAccountVendor.id = undefined;
    clearVirtualAccountAdaptersForTests();
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is the router's own connection when no synced account serves the model", () => {
    expect(decide(chat(ROUTER_ONLY_MODEL), ROUTER_ONLY_MODEL)).toEqual({
      profileId: CONNECTION,
      operatorPickedModel: true,
    });
  });

  it("is a synced account that serves the model, on its own provider, never the direct one", () => {
    expect(decide(chat(SYNCED_MODEL), SYNCED_MODEL)).toEqual({
      profileId: FIRST,
      provider: "anthropic",
      allowedProfileIds: [FIRST, SECOND],
    });
  });

  it.each([
    ["the only one", [FIRST]],
    ["one of two", [FIRST, SECOND]],
  ])("is no synced account that is off for Chat while the vendor's direct one is on: %s", (_label, serving) => {
    const store = accounts({
      accountPlace: { [FIRST]: "not_routable", [SECOND]: "not_routable", [DIRECT]: "routable" },
    });
    for (const id of [FIRST, SECOND].filter((synced) => !serving.includes(synced))) {
      Object.assign(store.profiles[id] ?? {}, { servedModels: ["another-model"] });
    }
    state.store = store;
    expect(decide(chat(SYNCED_MODEL), SYNCED_MODEL)).toEqual({ skip: "account_unavailable" });
  });

  it("is the synced account that is on for Chat, when another that serves the model is off for it", () => {
    state.store = accounts({ accountPlace: { [FIRST]: "not_routable", [SECOND]: "routable", [DIRECT]: "routable" } });
    expect(decide(chat(SYNCED_MODEL), SYNCED_MODEL)).toEqual({
      profileId: SECOND,
      provider: "anthropic",
      allowedProfileIds: [SECOND],
    });
  });

  it("is the synced account the chat is on while that one can serve", () => {
    const entry = chat(SYNCED_MODEL, { authProfileOverride: SECOND, authProfileOverrideSource: "auto" });
    expect(decide(entry, SYNCED_MODEL)).toMatchObject({ profileId: SECOND });
  });

  describe("while the synced account the chat is on is at its limit", () => {
    const answeredBy = (profileId: string) => {
      const request = { startedAt: 1, provider: "anthropic", model: SYNCED_MODEL, authProfileId: profileId };
      return chat(SYNCED_MODEL, { lastTurn: { sessionId: "s-1", turn: {}, request } } as Partial<SessionEntry>);
    };
    const until = Date.now() + 3_600_000;
    const accountLimit = { usageCooldownUntil: until };
    const modelLimit = { modelCooldowns: { [SYNCED_MODEL]: { until, reason: "usage_limit_reached" } } };

    it("is another one that serves the model", () => {
      state.store = accounts({ usageStats: { [FIRST]: accountLimit } });
      expect(decide(answeredBy(FIRST), SYNCED_MODEL)).toMatchObject({ profileId: SECOND });
    });

    it.each([
      ["the account's own limit", accountLimit],
      ["a limit on the model alone", modelLimit],
      ["a rest after an overload", { cooldownUntil: until, failureCounts: { overloaded: 1 } }],
    ])("is none where the vendor allows no move between its accounts: %s", (_label, limit) => {
      oneAccountVendor.id = "anthropic";
      state.store = accounts({ usageStats: { [FIRST]: limit } });
      expect(decide(answeredBy(FIRST), SYNCED_MODEL)).toEqual({ skip: "account_unavailable" });
      expect(decide(answeredBy(SECOND), SYNCED_MODEL)).toMatchObject({ profileId: SECOND });
    });

    it("is none there either when the chat's last turn ended at that limit, before any answer", () => {
      oneAccountVendor.id = "anthropic";
      state.store = accounts({ usageStats: { [FIRST]: accountLimit } });
      const keptAccounts = { sessionId: "s-1", byProvider: { anthropic: FIRST } };
      expect(decide(chat(SYNCED_MODEL, { keptAccounts }), SYNCED_MODEL)).toEqual({ skip: "account_unavailable" });
    });
  });

  it.each(["agent", "auto", "rule"] as const)("is never the router's connection for a model chosen by: %s", (by) => {
    expect(decide(chat(ROUTER_ONLY_MODEL, { modelInitiatedBy: by }), ROUTER_ONLY_MODEL)).not.toHaveProperty(
      "operatorPickedModel",
    );
  });

  it("is never the router's connection for a model other than the picked one", () => {
    expect(decide(chat(SYNCED_MODEL), ROUTER_ONLY_MODEL)).not.toHaveProperty("operatorPickedModel");
  });

  it("is never the router's connection while it can reach an account outside the chat's pool", () => {
    pool([FIRST, DIRECT]);
    expect(decide(chat(ROUTER_ONLY_MODEL), ROUTER_ONLY_MODEL)).not.toHaveProperty("operatorPickedModel");
  });

  it("is none for an agent's compaction while agents may not use an account behind the connection", () => {
    const off = { [SECOND]: { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" } };
    state.store = accounts({ agentUse: off });
    expect(decide(chat(ROUTER_ONLY_MODEL), ROUTER_ONLY_MODEL, false)).toEqual({ skip: "account_unavailable" });
    expect(decide(chat(ROUTER_ONLY_MODEL), ROUTER_ONLY_MODEL)).toMatchObject({ profileId: CONNECTION });
  });

  describe("in the run that repeats the last turn", () => {
    const turn = {
      sessionId: "s-1",
      sessionKey: SESSION_KEY,
      agentId: "main",
      sessionFile: PLACE.sessionFile,
      workspaceDir: PLACE.workspaceDir,
      agentDir: PLACE.agentDir,
      provider: "cliproxy",
      model: ROUTER_ONLY_MODEL,
      authProfileId: CONNECTION,
    };
    const request = { sessionKey: SESSION_KEY, sessionId: "s-1", source: "user" as const };

    it("says the model is the operator's pick while the chat's row does", async () => {
      state.entry = chat(ROUTER_ONLY_MODEL);
      await runCompactOnlyTurn({ turn, request, episodeId: "cmp-1" });
      expect(runEmbeddedPiAgent).toHaveBeenCalledWith(expect.objectContaining({ operatorPickedModel: true }));
    });

    it("says nothing once the chat's row names another model", async () => {
      state.entry = chat(SYNCED_MODEL);
      await runCompactOnlyTurn({ turn, request, episodeId: "cmp-1" });
      expect(runEmbeddedPiAgent.mock.calls[0]?.[0]).not.toHaveProperty("operatorPickedModel");
    });
  });
});

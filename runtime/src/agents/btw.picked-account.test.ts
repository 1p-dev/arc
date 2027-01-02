import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which account pays for a side question, in a chat whose account a person picked and in one on a coding harness, which
 * can have a pool of its own. The account order, the route and the
 * key lookup are the real ones; only the transcript, the model registry and the model call stand in, and the key the
 * call is given says which account answered.
 */

const streamSimple = vi.hoisted(() => vi.fn());
/** Accounts past their plan's own early stop. */
const pastPlanStop = vi.hoisted(() => new Set<string>());

vi.mock("./pi-api-registry.js", () => ({ streamSimple }));
vi.mock("./auth-profiles/plan-own-stop.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/plan-own-stop.js")>()),
  planOwnStopMatcher: () => (profileId: string) => pastPlanStop.has(profileId),
}));
vi.mock("./simple-completion-transport.js", () => ({
  prepareModelForSimpleCompletion: ({ model }: { model: unknown }) => model,
}));
vi.mock("@earendil-works/pi-coding-agent/core/session-manager", () => ({
  SessionManager: {
    open: () => ({
      getLeafEntry: () => null,
      buildSessionContext: () => ({
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
      }),
    }),
  },
}));
vi.mock("./models-config.js", () => ({ ensurePlayerOneModelsJson: async () => {} }));
vi.mock("./pi-model-discovery.js", () => ({ discoverAuthStorage: () => ({}), discoverModels: async () => ({}) }));
vi.mock("./pi-embedded-runner/model.js", () => ({
  resolveModelWithRegistry: ({ provider, modelId }: { provider: string; modelId: string }) => ({
    provider,
    id: modelId,
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
  }),
}));

import { clearModelAccountRefusals, noteModelRefusedByAccount } from "../canon/model-account-refusal.js";
import { setProviderExtensionInstalledResolver } from "../canon/provider-extension-installed.js";
import type { SessionEntry } from "../config/sessions.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createProject, setSessionProjectId } from "../projects/store.js";
import { createSessionTarget } from "../sessions/session-target.js";
import { recheckAuthSingleStoreEnabled } from "./auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { runBtwSideQuestion } from "./btw.js";
import { recordAccountModelList, resetAccountModelListsForTests } from "./providers/router-account-lists.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "./providers/virtual-account-adapter.js";
import { writeAccountPool } from "./routing/pools-store.js";
import { reconcilePendingRouterDrops } from "./routing/removed-accounts.js";
import { flushRouterCaches, resolveRoute } from "./routing/router.js";
import {
  closeRoutingStore,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "./routing/store.js";
import { sideQuestionHarnessPayer } from "./side-question-payer.js";
import { runInTurnUseScope } from "./turn-use-scope.js";

const MODEL = "claude-opus-5-5";
const VIA_1 = "anthropic:via:cliproxy:a1";
const VIA_2 = "anthropic:via:cliproxy:a2";

function routerAccount(prefix: string) {
  return {
    type: "api_key" as const,
    provider: "anthropic",
    key: `key-${prefix}`, // secret-scan-ok: test fixture
    accountKind: "subscription" as const,
    servedModels: [MODEL],
    servedKinds: ["chat" as const],
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix,
      ref: `auth_${prefix}`,
      label: "CLIProxyAPI",
    },
  };
}

describe("the account a side question runs on", () => {
  let tmpDir = "";
  let agentDir = "";
  let previousStateDir: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "btw-picked-account-"));
    agentDir = path.join(tmpDir, "agents", "main", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    setProvidersDbPathForTests(path.join(tmpDir, "providers.db"));
    clearRuntimeAuthProfileStoreSnapshots();
    clearVirtualAccountAdaptersForTests();
    setProviderExtensionInstalledResolver(() => true);
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    streamSimple.mockReset().mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "text_delta", delta: "Side answer." };
      },
    }));
  });

  afterEach(() => {
    pastPlanStop.clear();
    clearModelAccountRefusals();
    resetAccountModelListsForTests();
    setProviderExtensionInstalledResolver(undefined);
    clearVirtualAccountAdaptersForTests();
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    flushRouterCaches();
    clearRuntimeAuthProfileStoreSnapshots();
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seed(
    profiles: AuthProfileStore["profiles"],
    firstModel: string,
    resting?: string,
    place: "routable" | "not_routable" = "routable",
  ) {
    const ids = Object.keys(profiles);
    const store: AuthProfileStore = {
      version: 1,
      profiles,
      accountPlace: Object.fromEntries(ids.map((id) => [id, place])),
      order: { anthropic: ids },
      ...(resting ? { usageStats: { [resting]: { cooldownUntil: Date.now() + 60_000, errorCount: 1 } } } : {}),
    };
    saveAuthProfileStore(store);
    saveAuthProfileStore(store, agentDir);
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ids,
      strategy: { kind: "inherit" },
    });
    writeRoutingTable({ default: { models: [firstModel] } });
    flushRouterCaches();
  }

  /** Asks a side question and returns the key the model call was given. */
  async function keyUsed(entry: Partial<SessionEntry>, sessionKey = "agent:main:main"): Promise<string | undefined> {
    const sessionEntry: SessionEntry = { sessionId: "s-1", sessionFile: "s-1.jsonl", updatedAt: 1, ...entry };
    await runBtwSideQuestion({
      cfg: {},
      agentDir,
      provider: "anthropic",
      model: MODEL,
      question: "Quick question?",
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      resolvedReasoningLevel: "off",
      isNewSession: false,
    });
    expect(streamSimple).toHaveBeenCalledTimes(1);
    return (streamSimple.mock.calls[0]?.[2] as { apiKey?: string } | undefined)?.apiKey;
  }

  const DIRECT = {
    "anthropic:acct-a": { type: "api_key" as const, provider: "anthropic", key: "key-a" }, // secret-scan-ok: test fixture
    "anthropic:acct-b": { type: "api_key" as const, provider: "anthropic", key: "key-b" }, // secret-scan-ok: test fixture
  };

  it("is the picked account, not the one the route's first model names", async () => {
    seed(DIRECT, `anthropic/${MODEL}@anthropic:acct-a`);
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source !== "none" && route.primaryProfileId).toBe("anthropic:acct-a");

    expect(await keyUsed({ authProfileOverride: "anthropic:acct-b", authProfileOverrideSource: "user" })).toBe("key-b");
  });

  it("is another one on for Chat while the picked account's router is off, with no pools", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [VIA_1]: routerAccount("a1"), "anthropic:acct-a": DIRECT["anthropic:acct-a"] },
      accountPlace: { "anthropic:acct-a": "routable" },
    };
    saveAuthProfileStore(store);
    saveAuthProfileStore(store, agentDir);
    upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: false, discovery: false }, "operator");
    expect(await keyUsed({ authProfileOverride: VIA_1, authProfileOverrideSource: "user" })).toBe("key-a");
  });

  it("is the picked one kept for when it is picked, while the router of the others is off", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [VIA_1]: routerAccount("a1"), "anthropic:acct-a": DIRECT["anthropic:acct-a"] },
      accountPlace: { [VIA_1]: "routable", "anthropic:acct-a": "not_routable" },
    };
    saveAuthProfileStore(store);
    saveAuthProfileStore(store, agentDir);
    upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: false, discovery: false }, "operator");
    expect(await keyUsed({ authProfileOverride: "anthropic:acct-a", authProfileOverrideSource: "user" })).toBe("key-a");
  });

  it("is none while the provider is switched off: the question is refused with the reason", async () => {
    seed(DIRECT, `anthropic/${MODEL}@anthropic:acct-a`);
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: false, discovery: false }, "operator");
    await expect(keyUsed({})).rejects.toThrow('Provider "anthropic" is switched off.');
    expect(streamSimple).not.toHaveBeenCalled();
  });

  it("is the route's account in a chat with nothing picked", async () => {
    seed(DIRECT, `anthropic/${MODEL}@anthropic:acct-a`);

    expect(await keyUsed({})).toBe("key-a");
  });

  it("is never an account the route names outside the chat's pool", async () => {
    seed(DIRECT, `anthropic/${MODEL}@anthropic:acct-a`);
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();

    await keyUsed({}).catch(() => undefined);
    const keys = streamSimple.mock.calls.map((call) => (call[2] as { apiKey?: string } | undefined)?.apiKey);
    expect(keys).not.toContain("key-a");
  });

  it("is none while the pools of the chat's project can't be read", async () => {
    seed(DIRECT, `anthropic/${MODEL}@anthropic:acct-a`);
    const project = createProject({ name: "Client work", allowedPools: ["default"] });
    setSessionProjectId("agent:main:main", project.id);
    getPlayerOneDb().prepare("UPDATE projects SET allowed_pools_json = '{}' WHERE id = ?").run(project.id);

    await expect(keyUsed({})).rejects.toThrow("Could not read the account pools");
    expect(streamSimple).not.toHaveBeenCalled();
  });

  it("is none then either in a chat whose saved account needs no sign-in, on another provider's model", async () => {
    const local = { type: "api_key" as const, provider: "ollama", key: "ollama-local" }; // secret-scan-ok: local marker
    seed({ ...DIRECT, "ollama:local": local }, `anthropic/${MODEL}`);
    const project = createProject({ name: "Client work", allowedPools: ["default"] });
    setSessionProjectId("agent:main:main", project.id);
    getPlayerOneDb().prepare("UPDATE projects SET allowed_pools_json = '{}' WHERE id = ?").run(project.id);

    await expect(keyUsed({ authProfileOverride: "ollama:local", authProfileOverrideSource: "auto" })).rejects.toThrow(
      "Could not read the account pools",
    );
    expect(streamSimple).not.toHaveBeenCalled();
  });

  const ROUTER = { [VIA_1]: routerAccount("a1"), [VIA_2]: routerAccount("a2") };
  const PICK = { providerOverride: "anthropic", modelOverride: MODEL, authProfileOverride: VIA_1 };

  it.each([
    ["a recorded pick", { ...PICK, authProfileOverrideSource: "user" as const }],
    ["an older pick with no recorded source", PICK],
  ])("stays the picked router account at its limit while its adapter is not loaded: %s", async (_label, entry) => {
    seed(ROUTER, `anthropic/${MODEL}`, VIA_1);

    expect(await keyUsed(entry)).toBe("key-a1");
  });

  it.each([
    ["the route's account, with a model and account picked", { authProfileOverride: VIA_1 }, true, "key-a"],
    [
      "the route's account, with the account in the picked model",
      { modelOverride: `${MODEL}@${VIA_1}` },
      true,
      "key-a",
    ],
    ["another account, with a route that names none", { authProfileOverride: VIA_1 }, false, "key-a"],
  ])("while its router may have deleted the picked one, is %s", async (_label, pick, routeNamesAccount, key) => {
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
    recheckAuthSingleStoreEnabled();
    try {
      seed(DIRECT, routeNamesAccount ? `anthropic/${MODEL}@anthropic:acct-a` : `anthropic/${MODEL}`);
      reconcilePendingRouterDrops({
        connectionProfileId: "cliproxy:default",
        liveProfileIds: new Set(),
        listedIdentities: new Set(),
        newlyMissing: [{ profileId: VIA_1, identityHash: "identity of a1" }],
      });
      const entry = { providerOverride: "anthropic", modelOverride: MODEL, ...pick };
      expect(await keyUsed({ ...entry, authProfileOverrideSource: "user" })).toBe(key);
    } finally {
      vi.unstubAllEnvs();
      recheckAuthSingleStoreEnabled();
    }
  });

  it.each([
    { what: "an account", pick: { authProfileOverride: VIA_1, authProfileOverrideSource: "user" as const } },
    { what: "a model on an account", pick: { providerOverride: "anthropic", modelOverride: `${MODEL}@${VIA_1}` } },
  ])("is never one that is only when picked, while the router doesn't list the pick of $what", async ({ pick }) => {
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
    recheckAuthSingleStoreEnabled();
    try {
      seed(DIRECT, `anthropic/${MODEL}`, undefined, "not_routable");
      reconcilePendingRouterDrops({
        connectionProfileId: "cliproxy:default",
        liveProfileIds: new Set(),
        listedIdentities: new Set(),
        newlyMissing: [{ profileId: VIA_1, identityHash: "identity of a1" }],
      });
      // The owner's own message is told why; a question with no known turn reads as an outsider's.
      const ownTurn = { outside: false, unattended: false };
      await expect(runInTurnUseScope(ownTurn, () => keyUsed(pick))).rejects.toThrow(
        "isn't listed by its router right now",
      );
      await expect(keyUsed(pick)).rejects.toThrow("This account can't be used right now.");
      expect(streamSimple).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      recheckAuthSingleStoreEnabled();
    }
  });

  it.each([
    { what: "past its plan's own stop", passOver: () => pastPlanStop.add("anthropic:acct-a") },
    {
      what: "that refused the model",
      passOver: () =>
        noteModelRefusedByAccount({ provider: "anthropic", modelId: MODEL, profileId: "anthropic:acct-a" }),
    },
  ])("while its router may have deleted the picked one, isn't one $what", async ({ passOver }) => {
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
    recheckAuthSingleStoreEnabled();
    try {
      seed(DIRECT, `anthropic/${MODEL}`);
      reconcilePendingRouterDrops({
        connectionProfileId: "cliproxy:default",
        liveProfileIds: new Set(),
        listedIdentities: new Set(),
        newlyMissing: [{ profileId: VIA_1, identityHash: "identity of a1" }],
      });
      passOver();
      expect(await keyUsed({ ...PICK, authProfileOverrideSource: "user" })).toBe("key-b");
    } finally {
      vi.unstubAllEnvs();
      recheckAuthSingleStoreEnabled();
    }
  });

  describe("when the picked account doesn't offer the model", () => {
    const pick = { authProfileOverride: "anthropic:acct-a", authProfileOverrideSource: "user" as const };
    beforeEach(() => recordAccountModelList("anthropic", "anthropic:acct-a", { models: [], fetchedAt: 1 }));

    it("is never one that is only when picked: the question is refused", async () => {
      seed(DIRECT, `anthropic/${MODEL}`, undefined, "not_routable");
      const ownTurn = { outside: false, unattended: false };
      await expect(runInTurnUseScope(ownTurn, () => keyUsed(pick))).rejects.toThrow("doesn't offer this model.");
      await expect(keyUsed(pick)).rejects.toThrow("This account doesn't offer this model.");
      expect(streamSimple).not.toHaveBeenCalled();
    });

    it("is another account that is on for Chat", async () => {
      seed(DIRECT, `anthropic/${MODEL}`);
      expect(await keyUsed(pick)).toBe("key-b");
    });
  });

  describe("what a refusal says of the account, on the owner's own message", () => {
    const EMAIL_ID = "anthropic:jane.doe@example.com";

    /** The error a side question about `EMAIL_ID` ends in, in a chat that is sandboxed or not. */
    async function errorOf(mode: "all" | "off", more: { waitingPickAlone?: string } = {}): Promise<string> {
      const sessionKey = "agent:main:main";
      const sessionEntry: SessionEntry = {
        sessionId: "s-1",
        sessionFile: "s-1.jsonl",
        updatedAt: 1,
        authProfileOverride: EMAIL_ID,
        authProfileOverrideSource: "user",
      };
      return await runInTurnUseScope({ outside: false, unattended: false }, () =>
        runBtwSideQuestion({
          cfg: { agents: { defaults: { sandbox: { mode } } } },
          agentDir,
          provider: "anthropic",
          model: MODEL,
          question: "Quick question?",
          sessionEntry,
          sessionStore: { [sessionKey]: sessionEntry },
          sessionKey,
          resolvedReasoningLevel: "off",
          isNewSession: false,
          ...more,
        }),
      ).then(
        () => "",
        (error: unknown) => (error as Error).message,
      );
    }

    it("leaves the picked account's name out in a sandboxed chat", async () => {
      const expired = {
        type: "token" as const,
        provider: "anthropic",
        token: "test-expired", // secret-scan-ok: test fixture
        expires: 1,
        metadata: { displayName: "Sam" },
      };
      seed({ [EMAIL_ID]: expired }, `anthropic/${MODEL}`);

      expect(await errorOf("off", { waitingPickAlone: EMAIL_ID })).toContain("Sam");
      const inSandbox = await errorOf("all", { waitingPickAlone: EMAIL_ID });
      expect(inSandbox).not.toBe("");
      expect(inSandbox).not.toMatch(/Sam|jane|example\.com/u);
      expect(streamSimple).not.toHaveBeenCalled();
    });

    it("shows an account id in an error as its stand-in in a sandboxed chat", async () => {
      seed(
        { [EMAIL_ID]: { type: "api_key", provider: "anthropic", key: "key-a" } }, // secret-scan-ok: test fixture
        `anthropic/${MODEL}`,
      );
      streamSimple.mockImplementation(() => {
        throw new Error(`Could not use profile "${EMAIL_ID}".`);
      });

      expect(await errorOf("off")).toContain(EMAIL_ID);
      expect(await errorOf("all")).toMatch(/^Could not use profile "anthropic:acct-[0-9a-f]{10}"\.$/u);
    });
  });

  it("is the account that last answered the chat, when the picked one doesn't serve the model", async () => {
    const third = "anthropic:via:cliproxy:a3";
    const unserving = { ...routerAccount("a1"), servedModels: ["claude-sonnet-5"] };
    seed({ [VIA_1]: unserving, [VIA_2]: routerAccount("a2"), [third]: routerAccount("a3") }, `anthropic/${MODEL}`);
    loadRouterAdapter();
    const request = { startedAt: 1, provider: "anthropic", model: MODEL, authProfileId: third, promptTokens: 5 };

    expect(
      await keyUsed({
        ...PICK,
        authProfileOverrideSource: "user",
        lastTurn: { sessionId: "s-1", turn: {}, request },
      }),
    ).toBe("key-a3");
  });

  it("may be another account of the same router once the adapter is loaded", async () => {
    seed(ROUTER, `anthropic/${MODEL}`, VIA_1);
    loadRouterAdapter();

    expect(await keyUsed({ ...PICK, authProfileOverrideSource: "user" })).toBe("key-a2");
  });

  describe("in a chat on a coding harness", () => {
    const HARNESS_CHAT = "agent:coder:acp:11111111-1111-4111-8111-111111111111";
    const ORDINARY_CHAT = "agent:planner:chat:22222222-2222-4222-8222-222222222222";
    const ON_CLAUDE: Partial<SessionEntry> = {
      acp: {
        backend: "acpx",
        agent: "claude",
        runtimeSessionName: "runtime:btw",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
    };

    function onClaudeForOrdinaryAgent(): Partial<SessionEntry> {
      const made = createSessionTarget({
        sessionKey: ORDINARY_CHAT,
        kind: "harness",
        harness: "claude",
        place: { kind: "gateway" },
        recordedAt: 1,
      });
      if (!made.ok) {
        throw new Error(made.error);
      }
      return { ...ON_CLAUDE, sessionTarget: made.target };
    }

    /** Default Pool pays with `key-a`, the pool Studio with `key-b`. */
    function seedTwoPools(studio: { allowedHarnesses?: ("arc" | "claude")[]; resting?: string } = {}) {
      seed(DIRECT, `anthropic/${MODEL}`, studio.resting);
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["anthropic:acct-a"],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: "studio",
        name: "Studio",
        isDefault: false,
        accountOrder: ["anthropic:acct-b"],
        strategy: { kind: "inherit" },
        ...(studio.allowedHarnesses ? { allowedHarnesses: studio.allowedHarnesses } : {}),
      });
      flushRouterCaches();
    }

    it("is the harness's own pool's", async () => {
      seedTwoPools();
      writeHarnessPoolValue("claude", { accounts: [], poolId: "studio" });

      expect(await keyUsed(ON_CLAUDE, HARNESS_CHAT)).toBe("key-b");
    });

    it("is not the one of the route the message was given under another pool", async () => {
      seedTwoPools();
      writeHarnessPoolValue("claude", { accounts: [], poolId: "studio" });
      writeRoutingTable({ default: { models: [`anthropic/${MODEL}@anthropic:acct-a`] } });
      flushRouterCaches();

      await keyUsed(ON_CLAUDE, HARNESS_CHAT).catch(() => undefined);
      const keys = streamSimple.mock.calls.map((call) => (call[2] as { apiKey?: string } | undefined)?.apiKey);
      expect(keys).not.toContain("key-a");
    });

    it("never moves to Default Pool while the harness's pool is at its limit", async () => {
      seedTwoPools({ resting: "anthropic:acct-b" });
      writeHarnessPoolValue("claude", { accounts: [], poolId: "studio" });

      await keyUsed(ON_CLAUDE, HARNESS_CHAT).catch(() => undefined);
      const keys = streamSimple.mock.calls.map((call) => (call[2] as { apiKey?: string } | undefined)?.apiKey);
      expect(keys).not.toContain("key-a");
    });

    it("is the pool's a person picked for the chat, ahead of the harness's", async () => {
      seedTwoPools();
      writeHarnessPoolValue("claude", { accounts: [], poolId: "default" });

      expect(await keyUsed({ ...ON_CLAUDE, poolId: "studio", poolAssignedBy: "operator" }, HARNESS_CHAT)).toBe("key-b");
    });

    it("is Default Pool's for an ordinary agent, as for its messages there", async () => {
      seedTwoPools();
      writeHarnessPoolValue("claude", { accounts: [], poolId: "studio" });

      expect(await keyUsed(onClaudeForOrdinaryAgent(), ORDINARY_CHAT)).toBe("key-a");
    });

    describe.each([
      { who: "an ordinary agent", sessionKey: ORDINARY_CHAT, entryOf: onClaudeForOrdinaryAgent },
      { who: "a harness agent", sessionKey: HARNESS_CHAT, entryOf: () => ON_CLAUDE },
    ])("while the row of $who can't be read", ({ sessionKey, entryOf }) => {
      it("is nobody's when no pool is set: the question is refused and says why", async () => {
        seedTwoPools();
        writeHarnessPoolValue("claude", { accounts: [], poolId: "studio" });
        getPlayerOneDb().exec("DROP TABLE agent_harness");

        await expect(keyUsed(entryOf(), sessionKey)).rejects.toThrow(
          "The account pool this chat pays from can't be read now. Nothing was sent.",
        );
        expect(streamSimple).not.toHaveBeenCalled();
      });

      it("is still the pool's a person picked for the chat", async () => {
        seedTwoPools();
        writeHarnessPoolValue("claude", { accounts: [], poolId: "default" });
        getPlayerOneDb().exec("DROP TABLE agent_harness");

        const picked = { poolId: "studio", poolAssignedBy: "operator" } as const;
        expect(await keyUsed({ ...entryOf(), ...picked }, sessionKey)).toBe("key-b");
      });
    });

    it("asks the model the chat runs, not the one Arc's route names, on the chat's own pool", async () => {
      seedTwoPools();
      writeAccountPool({
        id: "openai-only",
        name: "OpenAI only",
        isDefault: false,
        accountOrder: ["openai:acct-c"],
        strategy: { kind: "inherit" },
      });
      const store: AuthProfileStore = {
        version: 1,
        profiles: { ...DIRECT, "openai:acct-c": { type: "api_key", provider: "openai", key: "key-c" } }, // secret-scan-ok: test fixture
        accountPlace: { "anthropic:acct-a": "routable", "anthropic:acct-b": "routable", "openai:acct-c": "routable" },
      };
      saveAuthProfileStore(store);
      saveAuthProfileStore(store, agentDir);
      upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      writeHarnessPoolValue("codex", { accounts: [], poolId: "openai-only" });
      flushRouterCaches();
      const onCodex = (model?: string): Partial<SessionEntry> => ({
        acp: { ...ON_CLAUDE.acp!, agent: "codex", ...(model ? { runtimeOptions: { model } } : {}) },
      });

      // Nothing says which model the chat runs: the route's has no account in the chat's pool.
      await expect(keyUsed(onCodex(), HARNESS_CHAT)).rejects.toThrow(
        /OpenAI only, has no account for it\. Nothing was sent\. Send the question as a normal message/,
      );
      expect(streamSimple).not.toHaveBeenCalled();

      expect(await keyUsed(onCodex("openai/gpt-6"), HARNESS_CHAT)).toBe("key-c");
      expect(streamSimple.mock.calls[0]?.[0]).toMatchObject({ provider: "openai", id: "gpt-6" });
    });

    it("is nobody's when the account a person picked has left the chat's pool", async () => {
      seedTwoPools();
      writeHarnessPoolValue("claude", { accounts: [], poolId: "studio" });
      const picked = { ...PICK, authProfileOverride: "anthropic:acct-a", authProfileOverrideSource: "user" as const };

      await expect(keyUsed({ ...ON_CLAUDE, ...picked }, HARNESS_CHAT)).rejects.toThrow("not in its account pool now");
      expect(streamSimple).not.toHaveBeenCalled();
    });

    it("is one of the harness's own list where it has no pool", async () => {
      seed(
        { ...DIRECT, "anthropic:acct-b": { type: "token", provider: "anthropic", token: "key-b" } }, // secret-scan-ok: test fixture
        `anthropic/${MODEL}`,
      );
      writeHarnessPoolValue("claude", {
        accounts: [{ profileId: "anthropic:acct-b" }],
        out: ["anthropic:acct-a"],
      });

      expect(await keyUsed(ON_CLAUDE, HARNESS_CHAT)).toBe("key-b");
    });

    it.each([
      { what: "a pick outside the list", list: "anthropic:acct-b", out: "anthropic:acct-a", key: "key-b" },
      { what: "a pick on the list", list: "anthropic:acct-a", out: "anthropic:acct-b", key: undefined },
    ])("is the harness's own list's when the picked account doesn't offer the model: $what", async (row) => {
      const token = (id: string) => ({ type: "token" as const, provider: "anthropic", token: id }); // secret-scan-ok: test fixture
      seed(
        { "anthropic:acct-a": token("key-a"), "anthropic:acct-b": token("key-b") },
        `anthropic/${MODEL}`,
        undefined,
        "not_routable",
      );
      writeHarnessPoolValue("claude", { accounts: [{ profileId: row.list }], out: [row.out] });
      await recordAccountModelList("anthropic", "anthropic:acct-a", { models: [], fetchedAt: 1 });
      const picked = { authProfileOverride: "anthropic:acct-a", authProfileOverrideSource: "user" as const };

      const asked = keyUsed({ ...ON_CLAUDE, ...picked }, HARNESS_CHAT);
      if (row.key) {
        expect(await asked).toBe(row.key);
      } else {
        await expect(asked).rejects.toThrow("This account doesn't offer this model.");
        expect(streamSimple).not.toHaveBeenCalled();
      }
    });

    it("is never a plan's key for a model that bills on it without a yes, in the harness's own list", () => {
      const PLAN_KEY = "volcengine-plan:default";
      seed(
        { [PLAN_KEY]: { type: "api_key", provider: "volcengine-plan", key: "key-plan" } }, // secret-scan-ok: test fixture
        `anthropic/${MODEL}`,
        undefined,
        "not_routable",
      );
      writeHarnessPoolValue("claude", { accounts: [{ profileId: PLAN_KEY }] });
      const payerFor = (provider: string) =>
        sideQuestionHarnessPayer({
          cfg: {},
          agentDir,
          provider,
          sessionKey: HARNESS_CHAT,
          sessionEntry: { sessionId: "s-1", updatedAt: 1, ...ON_CLAUDE },
        });

      expect(payerFor("volcengine-plan")).toEqual({ accounts: [PLAN_KEY] });
      expect(() => payerFor("volcengine")).toThrow("Claude Code's own list of accounts");
    });

    describe("with an account a person picked from the harness's own list", () => {
      const PICKED_B: Partial<SessionEntry> = {
        ...ON_CLAUDE,
        ...PICK,
        authProfileOverride: "anthropic:acct-b",
        authProfileOverrideSource: "user",
      };

      /**
       * The list holds `acct-b`, used only when picked, and then `acct-a`, on for chat. In the accounts' own order it
       * could be Claude Code's default list, and Default Pool would pay in its place.
       */
      function seedOwnList(b: AuthProfileStore["profiles"][string], resting?: string) {
        const store: AuthProfileStore = {
          version: 1,
          profiles: {
            "anthropic:acct-a": { type: "token", provider: "anthropic", token: "key-a" }, // secret-scan-ok: test fixture
            "anthropic:acct-b": b,
          },
          accountPlace: { "anthropic:acct-a": "routable", "anthropic:acct-b": "not_routable" },
          ...(resting ? { usageStats: { [resting]: { cooldownUntil: Date.now() + 60_000, errorCount: 1 } } } : {}),
        };
        seed(store.profiles, `anthropic/${MODEL}`);
        saveAuthProfileStore(store);
        saveAuthProfileStore(store, agentDir);
        writeHarnessPoolValue("claude", {
          accounts: [{ profileId: "anthropic:acct-b" }, { profileId: "anthropic:acct-a" }],
        });
        flushRouterCaches();
      }
      const SIGN_IN_B = { type: "token" as const, provider: "anthropic", token: "key-b" }; // secret-scan-ok: test fixture

      it("is that one, though it is used only when picked", async () => {
        seedOwnList(SIGN_IN_B);

        expect(await keyUsed(ON_CLAUDE, HARNESS_CHAT)).toBe("key-a");
        streamSimple.mockClear();
        expect(await keyUsed(PICKED_B, HARNESS_CHAT)).toBe("key-b");
      });

      it("is never another one while that one is at its limit", async () => {
        seedOwnList(SIGN_IN_B, "anthropic:acct-b");

        await keyUsed(PICKED_B, HARNESS_CHAT).catch(() => undefined);
        const keys = streamSimple.mock.calls.map((call) => (call[2] as { apiKey?: string } | undefined)?.apiKey);
        expect(keys).not.toContain("key-a");
      });

      it("is nobody's while that one can bill and has no OK in the list", async () => {
        seedOwnList({ type: "api_key", provider: "anthropic", key: "key-b" }); // secret-scan-ok: test fixture

        await expect(keyUsed(PICKED_B, HARNESS_CHAT)).rejects.toThrow("has no OK from you for it. Nothing was sent.");
        expect(streamSimple).not.toHaveBeenCalled();
      });
    });

    it.each([
      {
        what: "the pool doesn't allow Arc",
        value: { accounts: [], poolId: "studio" },
        allowedHarnesses: ["claude" as const],
        says: "this chat's account pool, Studio, doesn't allow Arc",
      },
      { what: "the pool can't be read", value: { accounts: [], poolId: "" }, says: "can't be read now" },
      {
        what: "no account of the harness's own list may be used",
        value: { accounts: [{ profileId: "anthropic:acct-b" }], out: ["anthropic:acct-a"] },
        says: "Claude Code's own list of accounts",
      },
    ])("is nobody's when $what: the question is refused and says why", async ({ value, allowedHarnesses, says }) => {
      seedTwoPools(allowedHarnesses ? { allowedHarnesses } : {});
      writeHarnessPoolValue("claude", value);

      const asked = keyUsed(ON_CLAUDE, HARNESS_CHAT);
      await expect(asked).rejects.toThrow(says);
      await expect(asked).rejects.toThrow("Nothing was sent.");
      expect(streamSimple).not.toHaveBeenCalled();
    });
  });

  function loadRouterAdapter() {
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Anthropic", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: "cliproxy:default", status: 500 },
      }),
      connectionHealth: () => ({ healthy: true }),
    });
  }
});

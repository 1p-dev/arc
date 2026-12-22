import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { withTempHome } from "../../test/helpers/temp-home.js";
import "../cron/isolated-agent.mocks.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import * as authProfilesModule from "../agents/auth-profiles.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import * as modelFallbackModule from "../agents/model-fallback.js";
import * as modelSelectionModule from "../agents/model-selection.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { setInheritedOperatorPoolProver } from "../agents/routing/session-pool-rule.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore, type SessionEntry } from "../config/sessions.js";
import { createInheritedOperatorPoolProver, readRowStrict } from "../gateway/inherited-operator-pool-proof.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createProject, setSessionProjectId } from "../projects/store.js";
import type { RuntimeEnv } from "../runtime.js";
import { agentCommand } from "./agent.js";

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

vi.mock("../agents/auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/auth-profiles.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: vi.fn(() => ({ version: 1, profiles: {} })),
  };
});

vi.mock("../agents/workspace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/workspace.js")>();
  return {
    ...actual,
    ensureAgentWorkspace: vi.fn(async ({ dir }: { dir: string }) => ({ dir })),
  };
});

vi.mock("../agents/command/session-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/command/session-store.js")>();
  return {
    ...actual,
    updateSessionStoreAfterAgentRun: vi.fn(async () => undefined),
  };
});

vi.mock("../agents/skills.js", () => ({
  buildWorkspaceSkillSnapshot: vi.fn(() => undefined),
}));

vi.mock("../agents/skills/refresh.js", () => ({
  getSkillsSnapshotVersion: vi.fn(() => 0),
}));

const runtime: RuntimeEnv = {
  log: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(() => {
    throw new Error("exit");
  }),
};

describe("agentCommand account-walk pool fence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSessionStoreCacheForTest();
    vi.mocked(loadModelCatalog).mockResolvedValue([]);
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
  });

  afterEach(() => {
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    setProvidersDbPathForTests(null);
    clearSessionStoreCacheForTest();
  });

  it("does not fall back to a disallowed stored session pool in the account walk when no Default Pool row exists", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:disallowed-stored-pool-no-default-row";
      const forbiddenAccount = "anthropic:forbidden-only";
      const defaultAccount = "anthropic:default-only";

      const project = createProject({ name: "Default-Only Project", allowedPools: ["default"] });
      setSessionProjectId(sessionKey, project.id);

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-disallowed-pool",
          updatedAt: Date.now(),
          poolId: "forbidden-pool",
          poolAssignedBy: "inherited",
        },
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [forbiddenAccount]: {
            type: "api_key",
            provider: "anthropic",
            key: "forb-test-key", // secret-scan-ok: inert fixture
          },
          [defaultAccount]: {
            type: "api_key",
            provider: "anthropic",
            key: "def-test-key", // secret-scan-ok: inert fixture
          },
        },
        accountPlace: {
          [forbiddenAccount]: "routable",
          [defaultAccount]: "routable",
        },
        arcUse: {
          [forbiddenAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
          [defaultAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
        },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

      const cfg = {
        agents: {
          defaults: {
            model: { primary: "anthropic/claude-opus-5-5" },
            models: { "anthropic/claude-opus-5-5": {} },
            workspace: path.join(home, "player-one"),
          },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      // Named pool exists, and NO stored "default" row exists in account_pools.
      writeAccountPool({
        id: "forbidden-pool",
        name: "Forbidden Pool",
        isDefault: false,
        accountOrder: [forbiddenAccount],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({
        default: { models: ["anthropic/claude-opus-5-5"] },
      });
      flushRouterCaches();

      const fallbackSpy = vi.spyOn(modelFallbackModule, "runWithModelFallback");
      let observedTurnPoolId: string | undefined;
      let observedRunPoolId: string | undefined;
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (callParams) => {
        observedRunPoolId = callParams.poolId;
        return {
          payloads: [{ text: "ok" }],
          meta: {
            durationMs: 5,
            agentMeta: { sessionId: "s-disallowed-pool", provider: "anthropic", model: "claude-opus-5-5" },
          },
        };
      });

      await agentCommand(
        {
          message: "run unpinned turn",
          sessionKey,
          onTurnUseContext: (ctx) => {
            observedTurnPoolId = ctx.poolId;
          },
        },
        runtime,
      );

      expect(fallbackSpy).toHaveBeenCalledTimes(1);
      expect(fallbackSpy.mock.calls[0]?.[0]?.poolId).toBeUndefined();
      expect(observedRunPoolId).toBeUndefined();
      expect(observedTurnPoolId).toBe("default");
    });
  });

  it("keeps an old child chat on the pool it already pays from, through a real turn, and tells the operator once", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:subagent:old-child";
      const oldAccount = "anthropic:old-pool-only";
      const defaultAccount = "anthropic:default-only";

      const project = createProject({ name: "Default-Only Project", allowedPools: ["default"] });
      setSessionProjectId(sessionKey, project.id);

      // As 4.0.74 wrote it (`subagent-spawn.ts:916-950` at v4.0.74): inherited, no mark; its parent is gone.
      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-old-child",
          updatedAt: Date.now(),
          spawnedBy: "agent:main:aa:gone-parent",
          poolId: "old-pool",
          poolAssignedBy: "inherited",
        } as SessionEntry,
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [oldAccount]: { type: "api_key", provider: "anthropic", key: "old-test-key" }, // secret-scan-ok: inert fixture
          [defaultAccount]: { type: "api_key", provider: "anthropic", key: "def-test-key" }, // secret-scan-ok: inert fixture
        },
        accountPlace: { [oldAccount]: "routable", [defaultAccount]: "routable" },
        arcUse: {
          [oldAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
          [defaultAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
        },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

      const cfg = {
        agents: {
          defaults: {
            model: { primary: "anthropic/claude-opus-5-5" },
            models: { "anthropic/claude-opus-5-5": {} },
            workspace: path.join(home, "player-one"),
          },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
      writeAccountPool({
        id: "old-pool",
        name: "Old Pool",
        isDefault: false,
        accountOrder: [oldAccount],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [defaultAccount],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5"] } });
      flushRouterCaches();

      // The gateway's prover, reading the real store; the chat is dated as made before the upgrade.
      const notify = vi.fn(async () => {});
      const notifyChat = vi.fn(() => true);
      const claimed = new Set<string>();
      setInheritedOperatorPoolProver(
        createInheritedOperatorPoolProver(
          { readRow: (key) => readRowStrict(key) },
          {
            readSessionProjectId: () => project.id,
            readProjectPolicy: () => ({ status: "present", allowedPools: ["default"] }),
            newPoolOf: () => "Default Pool",
            isClaimed: (key) => claimed.has(key),
            claim: (key) => {
              claimed.add(key);
            },
            warn: () => {},
            notifyChat,
            notify,
            poolName: (id) => id,
            projectName: () => "Default-Only Project",
          },
          { write: async () => false },
          {
            markSince: () => "2026-12-22T00:30:00.000Z",
            createdAtOf: (key) => (key === sessionKey ? "2026-12-10T09:00:00.000Z" : undefined),
            keyOfSessionId: () => sessionKey,
          },
        ),
      );

      let observedTurnPoolId: string | undefined;
      vi.mocked(runEmbeddedPiAgent).mockImplementation(async () => ({
        payloads: [{ text: "ok" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "s-old-child", provider: "anthropic", model: "claude-opus-5-5" },
        },
      }));

      try {
        for (const message of ["first turn after the update", "second turn"]) {
          await agentCommand(
            {
              message,
              sessionKey,
              onTurnUseContext: (ctx) => {
                observedTurnPoolId = ctx.poolId;
              },
            },
            runtime,
          );
          expect(observedTurnPoolId, message).toBe("old-pool");
          await new Promise((resolve) => setImmediate(resolve));
        }
        expect(notifyChat).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledTimes(1);
      } finally {
        setInheritedOperatorPoolProver(undefined);
      }
    });
  });
});

describe("agentCommand stored pin the pool fence passes over", () => {
  const sessionKey = "agent:main:aa:pinned-outside-pool";
  const poolAccount = "anthropic:pool-x-only";

  beforeEach(() => {
    vi.clearAllMocks();
    clearSessionStoreCacheForTest();
    vi.mocked(loadModelCatalog).mockResolvedValue([]);
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
  });

  afterEach(() => {
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    setProvidersDbPathForTests(null);
    clearSessionStoreCacheForTest();
  });

  async function runPinnedTurn(
    home: string,
    pin: { provider: string; model: string },
    entryPatch: Partial<SessionEntry> = {},
  ) {
    const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
    fs.mkdirSync(stateDir, { recursive: true });
    setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    setProvidersDbPathForTests(path.join(home, "providers.db"));

    const storePath = path.join(home, "sessions.json");
    const seed: Record<string, SessionEntry> = {
      [sessionKey]: {
        sessionId: "s-pinned-outside-pool",
        updatedAt: Date.now(),
        poolId: "pool-x",
        poolAssignedBy: "operator",
        providerOverride: pin.provider,
        modelOverride: pin.model,
        ...entryPatch,
      },
    };
    fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

    // Only an anthropic account exists, and it is the pool's: the pinned provider has none anywhere.
    const authStore: authProfilesModule.AuthProfileStore = {
      version: 1,
      profiles: {
        [poolAccount]: { type: "api_key", provider: "anthropic", key: "pool-x-test-key" }, // secret-scan-ok: inert fixture
      },
      accountPlace: { [poolAccount]: "routable" },
      arcUse: { [poolAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" } },
    };
    vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

    const cfg = {
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-5-5" },
          models: {
            "anthropic/claude-opus-5-5": {},
            "openai/gpt-5": {},
            "player-one-dev-fake/echo-error": {},
          },
          workspace: path.join(home, "player-one"),
        },
      },
      session: { store: storePath, mainKey: "main" },
    } as PlayerOneConfig;
    if (!getProvider("anthropic")) {
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    }
    vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
    authProfilesModule.saveAuthProfileStore(authStore);
    authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
    writeAccountPool({
      id: "pool-x",
      name: "Pool X",
      isDefault: false,
      accountOrder: [poolAccount],
      strategy: { kind: "inherit" },
    });
    writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5"] } });
    flushRouterCaches();
    // The pin is a catalogue model the agent may use: only the pool keeps it from running.
    vi.mocked(loadModelCatalog).mockResolvedValue([
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic", reasoning: true },
      ...(pin.model === "claude-opus-5-5" ? [] : [{ id: pin.model, name: pin.model, provider: pin.provider }]),
    ]);

    // The row as stored while the turn runs: what chat.activity and a reply's delivery read.
    let stored: SessionEntry | undefined;
    vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (callParams) => {
      stored = loadSessionStore(storePath, "test")[sessionKey];
      return {
        payloads: [{ text: "ok" }],
        meta: {
          durationMs: 5,
          agentMeta: {
            sessionId: "s-pinned-outside-pool",
            provider: callParams.provider ?? "",
            model: callParams.model ?? "",
          },
        },
      };
    });

    await agentCommand({ message: "pinned turn", sessionKey }, runtime);
    return { call: vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0], stored };
  }

  it("runs a real provider's pin with no account in the pool on the route, keeps the pin, and says so", async () => {
    await withTempHome(async (home) => {
      const { call, stored } = await runPinnedTurn(home, { provider: "openai", model: "gpt-5" });

      // The fence is unchanged: the pin does not run.
      expect(call?.provider).toBe("anthropic");
      expect(call?.model).toBe("claude-opus-5-5");
      // The transition card names the pin, the route model and the pool (ruling 24: every turn).
      expect(call?.preDispatchFallbackTransition).toMatchObject({
        fromProvider: "openai",
        fromModel: "gpt-5",
        toProvider: "anthropic",
        toModel: "claude-opus-5-5",
        detail: "No account for openai/gpt-5 is in Pool X",
      });
      // The pin stays stored; the record a channel or API reply carries once is kept beside it.
      expect(stored?.providerOverride).toBe("openai");
      expect(stored?.modelOverride).toBe("gpt-5");
      expect(stored?.temporaryFallback).toEqual({
        active: true,
        pinnedModel: "openai/gpt-5",
        fallbackModel: "anthropic/claude-opus-5-5",
        reason: "No account for openai/gpt-5 is in Pool X.",
        poolFence: true,
      });
    });
  });

  it("runs the route model at its own effort, not the level the chat set against the pin", async () => {
    const opus = { provider: "anthropic", model: "claude-opus-5-5" };
    const turn = async (pin: { provider: string; model: string }, entryPatch: Partial<SessionEntry>) => {
      vi.mocked(runEmbeddedPiAgent).mockClear();
      clearSessionStoreCacheForTest();
      return await withTempHome(async (home) => runPinnedTurn(home, pin, entryPatch));
    };
    // The route model's own effort, and a pin the pool serves running at the chat's level.
    const ownDefault = (await turn(opus, {})).call?.thinkLevel;
    expect(ownDefault).not.toBe("low");
    const served = await turn(opus, { thinkingLevel: "low" });
    expect(served.call?.preDispatchFallbackTransition).toBeUndefined();
    expect(served.call?.thinkLevel).toBe("low");

    // Fenced: the route model serving in the pin's place resolves its own effort, as any substitute does.
    const fenced = await turn({ provider: "openai", model: "gpt-5" }, { thinkingLevel: "low" });
    expect(fenced.call?.model).toBe("claude-opus-5-5");
    expect(fenced.call?.thinkLevel).toBe(ownDefault);
  });

  it("tells a dev-fake pin's chat the same way: a fixture provider has no account for the pool to list", async () => {
    await withTempHome(async (home) => {
      const { call, stored } = await runPinnedTurn(home, { provider: "player-one-dev-fake", model: "echo-error" });

      expect(call?.provider).toBe("anthropic");
      expect(call?.preDispatchFallbackTransition).toMatchObject({
        fromProvider: "player-one-dev-fake",
        fromModel: "echo-error",
        detail: "No account for player-one-dev-fake/echo-error is in Pool X",
      });
      expect(stored?.modelOverride).toBe("echo-error");
      expect(stored?.temporaryFallback).toMatchObject({
        pinnedModel: "player-one-dev-fake/echo-error",
        poolFence: true,
      });
    });
  });
});

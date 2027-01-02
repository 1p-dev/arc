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
import {
  closeRoutingStore,
  setModelIgnored,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore, type SessionEntry } from "../config/sessions.js";
import { createInheritedOperatorPoolProver, readRowStrict } from "../gateway/inherited-operator-pool-proof.js";
import { readSessionMessages } from "../gateway/session-utils.fs.js";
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
            model: { primary: "anthropic/claude-opus-5-6" },
            models: { "anthropic/claude-opus-5-6": {} },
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
        default: { models: ["anthropic/claude-opus-5-6"] },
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
            agentMeta: { sessionId: "s-disallowed-pool", provider: "anthropic", model: "claude-opus-5-6" },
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

  it("refuses a /model message onto a model the chat's pool can't run, and keeps the chat's model", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:model-outside-pool";
      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-model-outside-pool",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-6",
        },
      };
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));
      const allowed = { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" } as const;
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue({
        version: 1,
        profiles: {
          "anthropic:work": { type: "api_key", provider: "anthropic", key: "work-test-key" }, // secret-scan-ok: inert fixture
          "kimi:code": { type: "api_key", provider: "kimi", key: "kimi-test-key" }, // secret-scan-ok: inert fixture
        },
        accountPlace: { "anthropic:work": "routable", "kimi:code": "routable" },
        arcUse: { "anthropic:work": allowed, "kimi:code": allowed },
      });
      vi.spyOn(configModule, "loadConfig").mockReturnValue({
        agents: { defaults: { workspace: path.join(home, "player-one") } },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig);
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["anthropic:work"],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-6"] } });
      flushRouterCaches();

      await agentCommand({ message: "/model kimi/kimi-for-coding", sessionKey }, runtime);

      expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
      expect(loadSessionStore(storePath, "test")[sessionKey]).toMatchObject({
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-6",
      });
    });
  });

  describe.each([
    ["alone", (pick: string) => `/model ${pick}`, false],
    ["inside a message", (pick: string) => `Please /model ${pick} and carry on`, true],
  ])("a /model that may not be picked, %s", (_where, say, runs) => {
    const REFUSED = [
      [
        "ignored",
        "anthropic/claude-sonnet-5-6",
        "model_ignored",
        () => void setModelIgnored("anthropic/claude-sonnet-5-6", true),
      ],
      [
        "on a provider that is switched off",
        "kimi/kimi-for-coding",
        "provider_disabled",
        () => upsertProvider({ id: "kimi", type: "kimi", enabled: false, discovery: false }, "operator"),
      ],
      ["an image model", "google/gemini-3-pro-image", "model_disabled", () => {}],
    ] as const;
    const sessionKey = "agent:main:aa:model-refused";
    const sessionId = "s-model-refused";
    const account = "anthropic:work";

    /** Sends the message to a chat with this row, or with none, and reads back its row and the reasons it was given. */
    async function send(home: string, params: { pick: string; prepare: () => void; row?: Partial<SessionEntry> }) {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));
      const storePath = path.join(home, "sessions.json");
      const seed = params.row ? { [sessionKey]: { sessionId, updatedAt: Date.now(), ...params.row } } : {};
      fs.writeFileSync(storePath, JSON.stringify(seed));
      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [account]: { type: "api_key", provider: "anthropic", key: "work-test-key" }, // secret-scan-ok: inert fixture
        },
        accountPlace: { [account]: "routable" },
        arcUse: { [account]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" } },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
      const cfg = {
        agents: {
          defaults: {
            model: { primary: "anthropic/claude-opus-5-6" },
            models: { "anthropic/claude-opus-5-6": {} },
            workspace: path.join(home, "player-one"),
          },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-6"] } });
      params.prepare();
      flushRouterCaches();
      if (runs) {
        vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
          payloads: [{ text: "ok" }],
          meta: { durationMs: 5, agentMeta: { sessionId, provider: "anthropic", model: "claude-opus-5-6" } },
        });
      }

      await agentCommand({ message: say(params.pick), sessionKey, sessionId, senderIsOwner: true }, runtime);

      const reasons = readSessionMessages(sessionId, storePath).flatMap((message) => {
        const entry = (message as { playerOneSystem?: { type?: string; data?: { reason?: string } } }).playerOneSystem;
        return entry?.type === "model-refused" ? [entry.data?.reason] : [];
      });
      return { saved: loadSessionStore(storePath, "test")[sessionKey], reasons };
    }

    it.each(REFUSED)(
      "is refused when it is %s, and the chat keeps its model and account",
      async (_why, pick, reason, prepare) => {
        await withTempHome(async (home) => {
          const kept = {
            providerOverride: "anthropic",
            modelOverride: "claude-opus-5-6",
            authProfileOverride: account,
            authProfileOverrideSource: "user",
          } as const;
          const { saved, reasons } = await send(home, { pick, prepare, row: kept });

          expect(reasons).toEqual([reason]);
          expect(saved).toMatchObject(kept);
          expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(runs ? 1 : 0);
          if (runs) {
            expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]).toMatchObject({
              provider: "anthropic",
              model: "claude-opus-5-6",
              authProfileId: account,
            });
          }
        });
      },
    );

    // `1p agent --local --session-id <new id>`: the turn starts with no row, and its first write makes one.
    it.each(REFUSED)(
      "is refused when it is %s in a chat with no row yet, and none is saved with it",
      async (_why, pick, reason, prepare) => {
        await withTempHome(async (home) => {
          const { saved, reasons } = await send(home, { pick, prepare });

          expect(reasons).toEqual([reason]);
          expect(saved?.sessionId).toBe(sessionId);
          expect(saved?.modelOverride).toBeUndefined();
          expect(saved?.providerOverride).toBeUndefined();
        });
      },
    );
  });

  // The walk names resting accounts by their stand-ins for a sandboxed session.
  it.each([
    ["sandboxed", "all" as const, true],
    ["not sandboxed", "off" as const, false],
  ])("tells the model walk whether the session is sandboxed (%s)", async (_, mode, expected) => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));
      const account = "anthropic:default";
      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [account]: { type: "api_key", provider: "anthropic", key: "def-test-key" }, // secret-scan-ok: inert fixture
        },
        accountPlace: { [account]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
      const cfg = {
        agents: {
          defaults: {
            model: { primary: "anthropic/claude-opus-5-6" },
            models: { "anthropic/claude-opus-5-6": {} },
            workspace: path.join(home, "player-one"),
            sandbox: { mode },
          },
        },
        session: { store: path.join(home, "sessions.json"), mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-6"] } });
      flushRouterCaches();
      const fallbackSpy = vi.spyOn(modelFallbackModule, "runWithModelFallback");
      fallbackSpy.mockClear();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "ok" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "s-walk", provider: "anthropic", model: "claude-opus-5-6" },
        },
      });

      await agentCommand({ message: "run a turn", sessionKey: "agent:main:aa:walk-flag" }, runtime);

      expect(fallbackSpy).toHaveBeenCalledTimes(1);
      expect(fallbackSpy.mock.calls[0]?.[0]?.sandboxed === true).toBe(expected);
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
            model: { primary: "anthropic/claude-opus-5-6" },
            models: { "anthropic/claude-opus-5-6": {} },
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
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-6"] } });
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
          agentMeta: { sessionId: "s-old-child", provider: "anthropic", model: "claude-opus-5-6" },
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
    accounts?: Pick<authProfilesModule.AuthProfileStore, "profiles" | "accountPlace" | "arcUse">,
    runModel?: string,
    more: { models?: PlayerOneConfig["models"]; pools?: Record<string, string[]> } = {},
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
      ...accounts,
    };
    vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

    const cfg = {
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-5-6" },
          models: {
            "anthropic/claude-opus-5-6": {},
            "openai/gpt-5": {},
            "player-one-dev-fake/echo-error": {},
            "local-llm/small-model": {},
          },
          workspace: path.join(home, "player-one"),
        },
      },
      ...(more.models ? { models: more.models } : {}),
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
      accountOrder: Object.keys(authStore.profiles),
      strategy: { kind: "inherit" },
    });
    for (const [id, accountOrder] of Object.entries(more.pools ?? {})) {
      const isDefault = id === "default";
      const name = isDefault ? "Default Pool" : "Pool X";
      writeAccountPool({ id, name, isDefault, accountOrder, strategy: { kind: "inherit" } });
    }
    writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-6"] } });
    flushRouterCaches();
    // The pin is a catalogue model the agent may use: only the pool keeps it from running.
    vi.mocked(loadModelCatalog).mockResolvedValue([
      { id: "claude-opus-5-6", name: "Claude Opus 5.5", provider: "anthropic", reasoning: true },
      ...(pin.model === "claude-opus-5-6" ? [] : [{ id: pin.model, name: pin.model, provider: pin.provider }]),
    ]);

    // The row as stored while the turn runs: what chat.activity and a reply's delivery read.
    let stored: SessionEntry | undefined;
    // A refused turn leaves its answer unused: none is carried into the next.
    vi.mocked(runEmbeddedPiAgent).mockReset();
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

    const refused = await agentCommand(
      { message: "pinned turn", sessionKey, ...(runModel ? { model: runModel, allowModelOverride: true } : {}) },
      runtime,
    ).then(
      () => undefined,
      (error: unknown) => error as { attempts?: Array<{ code?: string }> },
    );
    if (refused && !accounts) {
      throw refused;
    }
    const after = loadSessionStore(storePath, "test")[sessionKey];
    return { call: vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0], stored, refused, after };
  }

  it("runs a real provider's pin with no account in the pool on the route, keeps the pin, and says so", async () => {
    await withTempHome(async (home) => {
      const { call, stored } = await runPinnedTurn(home, { provider: "openai", model: "gpt-5" });

      // The fence is unchanged: the pin does not run.
      expect(call?.provider).toBe("anthropic");
      expect(call?.model).toBe("claude-opus-5-6");
      // The transition card names the pin, the route model and the pool (ruling 24: every turn).
      expect(call?.preDispatchFallbackTransition).toMatchObject({
        fromProvider: "openai",
        fromModel: "gpt-5",
        toProvider: "anthropic",
        toModel: "claude-opus-5-6",
        detail: "No account for openai/gpt-5 is in Pool X",
      });
      // The pin stays stored; the record a channel or API reply carries once is kept beside it.
      expect(stored?.providerOverride).toBe("openai");
      expect(stored?.modelOverride).toBe("gpt-5");
      expect(stored?.temporaryFallback).toEqual({
        active: true,
        pinnedModel: "openai/gpt-5",
        fallbackModel: "anthropic/claude-opus-5-6",
        reason: "No account for openai/gpt-5 is in Pool X.",
        poolFence: true,
      });
    });
  });

  describe("with a picked account that is off in Arc", () => {
    const picked = "anthropic:picked";
    const turn = (home: string, other: "routable" | "not_routable", runModel?: string) =>
      runPinnedTurn(
        home,
        { provider: "anthropic", model: "claude-opus-5-6" },
        { authProfileOverride: picked, authProfileOverrideSource: "user" },
        {
          profiles: {
            [picked]: { type: "api_key", provider: "anthropic", key: "picked-test-key" }, // secret-scan-ok: inert fixture
            [poolAccount]: { type: "api_key", provider: "anthropic", key: "pool-x-test-key" }, // secret-scan-ok: inert fixture
          },
          accountPlace: { [picked]: "not_routable", [poolAccount]: other },
          arcUse: { [picked]: { allowed: false, by: "operator", at: "2026-12-12T12:00:00Z" } },
        },
        runModel,
      );

    it("asks the account named for the run, and the chat keeps its pick", async () => {
      await withTempHome(async (home) => {
        const { call, refused, after } = await turn(home, "not_routable", `anthropic/claude-opus-5-6@${poolAccount}`);

        expect(refused).toBeUndefined();
        expect(call?.authProfileId).toBe(poolAccount);
        expect(after?.authProfileOverride).toBe(picked);
        expect(after?.authProfileOverrideSource).toBe("user");
      });
    });

    it("refuses the model with that account's reason, asks no other only-when-picked one, and keeps the pick", async () => {
      await withTempHome(async (home) => {
        const { call, refused, after } = await turn(home, "not_routable");

        expect(call).toBeUndefined();
        expect(refused?.attempts?.map((attempt) => attempt.code)).toEqual(["not_used_in_arc"]);
        expect(after?.authProfileOverride).toBe(picked);
        expect(after?.authProfileOverrideSource).toBe("user");
        expect(after?.modelOverride).toBe("claude-opus-5-6");
      });
    });

    it("runs the model when another account is on for Chat", async () => {
      await withTempHome(async (home) => {
        const { call, refused } = await turn(home, "routable");

        expect(refused).toBeUndefined();
        expect(`${call?.provider}/${call?.model}`).toBe("anthropic/claude-opus-5-6");
        expect(call?.authProfileId).not.toBe(picked);
      });
    });
  });

  it("runs the route model at its own effort, not the level the chat set against the pin", async () => {
    const opus = { provider: "anthropic", model: "claude-opus-5-6" };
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
    expect(fenced.call?.model).toBe("claude-opus-5-6");
    expect(fenced.call?.thinkLevel).toBe(ownDefault);
  });

  describe("a picked local model that needs no key, with the default model on another account", () => {
    const LOCAL = { provider: "local-llm", model: "small-model" };
    const inDefault: Partial<SessionEntry> = { poolId: undefined, poolAssignedBy: undefined };
    const models = {
      providers: {
        "local-llm": {
          baseUrl: "http://127.0.0.1:8080/v1",
          api: "openai-completions",
          models: [
            {
              id: "small-model",
              name: "Small Model",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32_768,
              maxTokens: 4096,
            },
          ],
        },
      },
    } as PlayerOneConfig["models"];

    it("runs in Default Pool, and an earlier record of a switch away from it goes", async () => {
      await withTempHome(async (home) => {
        const earlier = {
          active: true,
          pinnedModel: "local-llm/small-model",
          fallbackModel: "anthropic/claude-opus-5-6",
          reason: "No account for local-llm/small-model is in Default Pool.",
          poolFence: true,
        } as const;
        const { call, after } = await runPinnedTurn(
          home,
          LOCAL,
          { ...inDefault, temporaryFallback: earlier },
          undefined,
          undefined,
          { models, pools: { default: [poolAccount, "local-llm:config"] } },
        );

        expect(`${call?.provider}/${call?.model}`).toBe("local-llm/small-model");
        expect(call?.preDispatchFallbackTransition).toBeUndefined();
        expect(after?.modelOverride).toBe("small-model");
        expect(after?.temporaryFallback).toBeUndefined();
      });
    });

    it.each([
      ["Default Pool, when only another pool lists it", inDefault, "Default Pool"],
      ["a named pool, even one that lists it", {}, "Pool X"],
    ])("is passed over in %s, and the chat is told", async (_label, row, poolName) => {
      await withTempHome(async (home) => {
        const { call, stored } = await runPinnedTurn(home, LOCAL, row, undefined, undefined, {
          models,
          pools: { default: [poolAccount], "pool-x": [poolAccount, "local-llm:config"] },
        });

        expect(`${call?.provider}/${call?.model}`).toBe("anthropic/claude-opus-5-6");
        expect(stored?.modelOverride).toBe("small-model");
        expect(stored?.temporaryFallback?.reason).toBe(`No account for local-llm/small-model is in ${poolName}.`);
      });
    });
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

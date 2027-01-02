import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import ollamaPlugin from "../../extensions/ollama/index.js";
import openaiPlugin from "../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { withTempHome } from "../../test/helpers/temp-home.js";
import "../cron/isolated-agent.mocks.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import * as authProfilesModule from "../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import * as autoModelRun from "../agents/auto-model/run.js";
import { FailoverError } from "../agents/failover-error.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import { isModelFallbackFailureError } from "../agents/model-fallback-failure.js";
import * as modelFallbackModule from "../agents/model-fallback.js";
import * as modelSelectionModule from "../agents/model-selection.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { REMOVED_ACCOUNT_ERROR_CODE } from "../agents/routing/removed-account-refusal.js";
import { reconcilePendingRouterDrops, recordRemovedAccounts } from "../agents/routing/removed-accounts.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore, type SessionEntry } from "../config/sessions.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import type { RuntimeEnv } from "../runtime.js";
import { agentCommand } from "./agent.js";

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin, openaiPlugin, ollamaPlugin]);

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

describe("agentCommand removed user pin preservation and live pin source fidelity", () => {
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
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
    flushRouterCaches();
    clearSessionStoreCacheForTest();
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    recheckAuthSingleStoreEnabled();
  });

  it("keeps a removed user pin intact in the session store and refuses with account_removed without walking fallback", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:removed-user-pin";
      const removedProfile = "anthropic:removed-work";
      const liveProfile = "anthropic:live-sibling";
      const fallbackProfile = "openai:fallback-key";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-removed-pin",
          updatedAt: Date.now(),
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [liveProfile]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
          [fallbackProfile]: { type: "api_key", provider: "openai", key: "sk-fallback" }, // secret-scan-ok
        },
        accountPlace: { [liveProfile]: "routable", [fallbackProfile]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

      const cfg = {
        agents: {
          defaults: {
            workspace: path.join(home, "player-one"),
          },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      if (!getProvider("openai")) {
        upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      recordRemovedAccounts([removedProfile], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({
        default: { models: ["anthropic/claude-opus-5-5", "openai/gpt-5.5"] },
      });
      flushRouterCaches();

      const fallbackSpy = vi.spyOn(modelFallbackModule, "runWithModelFallback");

      let caught: unknown;
      try {
        await agentCommand({ message: "hello", sessionKey }, runtime);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeDefined();
      expect(fallbackSpy).toHaveBeenCalledTimes(1);
      expect(fallbackSpy.mock.calls[0]?.[0]?.namedProfileId).toBe(removedProfile);
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();

      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
      expect(String(caught)).toContain("2026-12-21");
      expect(isModelFallbackFailureError(caught) && caught.attempts[0]?.code === REMOVED_ACCOUNT_ERROR_CODE).toBe(true);
    });
  });

  it("stops and preserves a removed user pin when only an account is pinned and the default route starts on another provider", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:removed-pin-other-provider";
      const removedProfile = "anthropic:removed-work";
      const openaiProfile = "openai:live-key";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-moved-provider",
          updatedAt: Date.now(),
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
        },
        accountPlace: { [openaiProfile]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

      const cfg = {
        agents: {
          defaults: { workspace: path.join(home, "player-one") },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("openai")) {
        upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      recordRemovedAccounts([removedProfile], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({
        default: { models: ["openai/gpt-5.5"] },
      });
      flushRouterCaches();

      const fallbackSpy = vi.spyOn(modelFallbackModule, "runWithModelFallback");

      let caught: unknown;
      try {
        await agentCommand({ message: "hello", sessionKey }, runtime);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeDefined();
      expect(fallbackSpy).toHaveBeenCalledTimes(1);
      expect(fallbackSpy.mock.calls[0]?.[0]?.namedProfileId).toBe(removedProfile);
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      expect(isModelFallbackFailureError(caught) && caught.attempts[0]?.code === REMOVED_ACCOUNT_ERROR_CODE).toBe(true);

      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
    });
  });

  it("leaves a removed user pin intact when an explicit run override uses another provider's model", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:explicit-other-provider";
      const removedProfile = "anthropic:removed-work";
      const openaiProfile = "openai:live-key";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-explicit-other",
          updatedAt: Date.now(),
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
        },
        accountPlace: { [openaiProfile]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

      const cfg = {
        agents: {
          defaults: { workspace: path.join(home, "player-one") },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("openai")) {
        upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      recordRemovedAccounts([removedProfile], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({
        default: { models: ["openai/gpt-5.5"] },
      });
      flushRouterCaches();

      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async () => ({
        payloads: [{ text: "explicit-ok" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "s-explicit-other", provider: "openai", model: "gpt-5.5" },
        },
      }));

      await agentCommand({ message: "hello", sessionKey, model: "openai/gpt-5.5" }, runtime);

      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
    });
  });

  it("stops and preserves the pin when the pinned model has left the allowlist and its pinned account was removed", async () => {
    for (const mode of ["authProfileOverride", "modelAt"] as const) {
      await withTempHome(async (home) => {
        const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
        fs.mkdirSync(stateDir, { recursive: true });
        setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
        setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
        setProvidersDbPathForTests(path.join(home, "providers.db"));

        const storePath = path.join(home, "sessions.json");
        const sessionKey = `agent:main:aa:allowlist-removed-${mode.toLowerCase()}`;
        const removedProfile = "anthropic:removed-allowlist";
        const openaiProfile = "openai:live-key";

        const seed: Record<string, SessionEntry> = {
          [sessionKey]:
            mode === "authProfileOverride"
              ? {
                  sessionId: `s-allow-${mode}`,
                  updatedAt: Date.now(),
                  providerOverride: "anthropic",
                  modelOverride: "claude-opus-5-6",
                  authProfileOverride: removedProfile,
                  authProfileOverrideSource: "user",
                }
              : {
                  sessionId: `s-allow-${mode}`,
                  updatedAt: Date.now(),
                  providerOverride: "anthropic",
                  modelOverride: `claude-opus-5-6@${removedProfile}`,
                },
        };
        fs.mkdirSync(path.dirname(storePath), { recursive: true });
        fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

        const authStore: authProfilesModule.AuthProfileStore = {
          version: 1,
          profiles: {
            [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
          },
          accountPlace: { [openaiProfile]: "routable" },
        };
        vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

        const cfg = {
          agents: {
            defaults: {
              workspace: path.join(home, "player-one"),
              models: { "openai/gpt-5.5": {} },
            },
          },
          session: { store: storePath, mainKey: "main" },
        } as PlayerOneConfig;
        if (!getProvider("openai")) {
          upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
        }
        vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
        authProfilesModule.saveAuthProfileStore(authStore);
        authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

        recordRemovedAccounts([removedProfile], "operator", Date.UTC(2026, 11, 21));
        writeRoutingTable({
          default: { models: ["openai/gpt-5.5"] },
        });
        flushRouterCaches();

        let caught: unknown;
        try {
          await agentCommand({ message: "hello", sessionKey }, runtime);
        } catch (err) {
          caught = err;
        }

        expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
        expect(isModelFallbackFailureError(caught) && caught.attempts[0]?.code === REMOVED_ACCOUNT_ERROR_CODE).toBe(
          true,
        );
        const persisted = loadSessionStore(storePath, "test");
        if (mode === "authProfileOverride") {
          expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
          expect(persisted[sessionKey]?.modelOverride).toBe("claude-opus-5-6");
        } else {
          expect(persisted[sessionKey]?.modelOverride).toBe(`claude-opus-5-6@${removedProfile}`);
        }
      });
    }
  });

  it("preserves raw authProfileOverrideSource for a present sourceless pin (never promotes it to user)", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:present-sourceless-pin";
      const liveProfile = "anthropic:live-account";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-sourceless",
          updatedAt: Date.now(),
          authProfileOverride: liveProfile,
        },
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [liveProfile]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
        },
        accountPlace: { [liveProfile]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

      const cfg = {
        agents: {
          defaults: { workspace: path.join(home, "player-one") },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      writeRoutingTable({
        default: { models: ["anthropic/claude-opus-5-5"] },
      });
      flushRouterCaches();

      const fallbackSpy = vi.spyOn(modelFallbackModule, "runWithModelFallback");
      let observedAuthProfileIdSource: string | undefined = "unset";
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (callParams) => {
        observedAuthProfileIdSource = callParams.authProfileIdSource;
        return {
          payloads: [{ text: "ok" }],
          meta: {
            durationMs: 5,
            agentMeta: {
              sessionId: "s-sourceless",
              provider: "anthropic",
              model: "claude-opus-5-5",
            },
          },
        };
      });

      await agentCommand({ message: "hello", sessionKey }, runtime);

      expect(fallbackSpy).toHaveBeenCalledTimes(1);
      expect(fallbackSpy.mock.calls[0]?.[0]?.namedProfileId).toBeUndefined();
      expect(observedAuthProfileIdSource).toBeUndefined();
    });
  });

  it("stops on model@<direct removed account> when it was the fenced pool's last account for that provider", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:removed-model-at-last";
      const removedProfile = "anthropic:removed-last-direct";
      const openaiProfile = "openai:fallback-key";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-model-at-last",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: `claude-opus-5-5@${removedProfile}`,
        },
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
        },
        accountPlace: { [openaiProfile]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

      const cfg = {
        agents: {
          defaults: { workspace: path.join(home, "player-one") },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      if (!getProvider("openai")) {
        upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [openaiProfile],
        strategy: { kind: "inherit" },
      });
      recordRemovedAccounts([removedProfile], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({
        default: { models: ["openai/gpt-5.5"] },
      });
      flushRouterCaches();

      const fallbackSpy = vi.spyOn(modelFallbackModule, "runWithModelFallback");

      let caught: unknown;
      try {
        await agentCommand({ message: "hello", sessionKey }, runtime);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeDefined();
      expect(fallbackSpy).toHaveBeenCalledTimes(1);
      expect(fallbackSpy.mock.calls[0]?.[0]?.namedProfileId).toBe(removedProfile);
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      expect(isModelFallbackFailureError(caught) && caught.attempts[0]?.code === REMOVED_ACCOUNT_ERROR_CODE).toBe(true);

      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.modelOverride).toBe(`claude-opus-5-5@${removedProfile}`);
      expect(persisted[sessionKey]?.providerOverride).toBe("anthropic");
    });
  });

  it("stops and preserves a removed router (:via:) model pin when a removal record exists", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:removed-via-pin";
      const viaProfile = "anthropic:via:cliproxy:a2";
      const outsideAnthropic = "anthropic:outside-pool";
      const openaiProfile = "openai:fallback-key";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-via-pin",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: `claude-opus-5-5@${viaProfile}`,
        },
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [outsideAnthropic]: { type: "api_key", provider: "anthropic", key: "sk-out" }, // secret-scan-ok
          [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
        },
        accountPlace: { [outsideAnthropic]: "routable", [openaiProfile]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

      const cfg = {
        agents: {
          defaults: { workspace: path.join(home, "player-one") },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      if (!getProvider("openai")) {
        upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [openaiProfile],
        strategy: { kind: "inherit" },
      });
      recordRemovedAccounts([viaProfile], "provider-disconnect", Date.UTC(2026, 11, 21));
      writeRoutingTable({
        default: { models: ["anthropic/claude-opus-5-5", "openai/gpt-5.5"] },
      });
      flushRouterCaches();

      let caught: unknown;
      try {
        await agentCommand({ message: "hello", sessionKey }, runtime);
      } catch (err) {
        caught = err;
      }

      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      expect(isModelFallbackFailureError(caught) && caught.attempts[0]?.code === REMOVED_ACCOUNT_ERROR_CODE).toBe(true);
      if (isModelFallbackFailureError(caught)) {
        expect(caught.attempts[0]?.error).toContain("Claude · via CLIProxyAPI");
        expect(caught.attempts[0]?.error).toContain(
          "Connecting the same router again at the same address, with its management key, brings this account back if the router still has it.",
        );
        expect(caught.attempts[0]?.error).not.toContain("a2");
      }
      const persisted = loadSessionStore(storePath, "test", { skipCache: true });
      expect(persisted[sessionKey]?.modelOverride).toBe(`claude-opus-5-5@${viaProfile}`);
      expect(persisted[sessionKey]?.providerOverride).toBe("anthropic");
    });
  });

  it("control: missing router (:via:) model pin without a removal record falls through", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:unrecorded-via-pin";
      const viaProfile = "anthropic:via:cliproxy:a2";
      const outsideAnthropic = "anthropic:outside-pool";
      const openaiProfile = "openai:fallback-key";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-via-unrecorded",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: `claude-opus-5-5@${viaProfile}`,
        },
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [outsideAnthropic]: { type: "api_key", provider: "anthropic", key: "sk-out" }, // secret-scan-ok
          [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
        },
        accountPlace: { [outsideAnthropic]: "routable", [openaiProfile]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

      const cfg = {
        agents: {
          defaults: { workspace: path.join(home, "player-one") },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      if (!getProvider("openai")) {
        upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [openaiProfile],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({
        default: { models: ["anthropic/claude-opus-5-5", "openai/gpt-5.5"] },
      });
      flushRouterCaches();

      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async () => ({
        payloads: [{ text: "via-moved" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "s-via-unrecorded", provider: "openai", model: "gpt-5.5" },
        },
      }));

      await agentCommand({ message: "hello", sessionKey }, runtime);

      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]?.provider).toBe("openai");
    });
  });

  it("explicit model on another provider with allowlist leaving out pinned model preserves the removed pin", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:explicit-allowlist-keep";
      const removedProfile = "anthropic:removed-explicit-allowlist";
      const openaiProfile = "openai:live-key";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-explicit-allowlist",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-5",
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
        },
        accountPlace: { [openaiProfile]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

      const cfg = {
        agents: {
          defaults: {
            workspace: path.join(home, "player-one"),
            models: { "openai/gpt-5.5": {} },
          },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("openai")) {
        upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      recordRemovedAccounts([removedProfile], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({ default: { models: ["openai/gpt-5.5"] } });
      flushRouterCaches();

      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async () => ({
        payloads: [{ text: "explicit-allowlist-ok" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "s-explicit-allowlist", provider: "openai", model: "gpt-5.5" },
        },
      }));

      await agentCommand({ message: "hello", sessionKey, model: "openai/gpt-5.5" }, runtime);

      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.providerOverride).toBe("anthropic");
      expect(persisted[sessionKey]?.modelOverride).toBe("claude-opus-5-5");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
    });
  });

  it("explicit run on an account-only chat whose own model fails with auth while a fallback answers does not promote over the removed pin", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:explicit-promo-keep";
      const removedProfile = "anthropic:removed-explicit-promo";
      const openaiProfile = "openai:live-key";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-explicit-promo",
          updatedAt: Date.now(),
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
        },
        accountPlace: { [openaiProfile]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

      const cfg = {
        agents: {
          defaults: { workspace: path.join(home, "player-one") },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("openai")) {
        upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      recordRemovedAccounts([removedProfile], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({ default: { models: ["openai/gpt-5.5", "openai/gpt-5.4"] } });
      flushRouterCaches();

      vi.mocked(runEmbeddedPiAgent)
        .mockRejectedValueOnce(
          new FailoverError("auth failed on explicit model", {
            reason: "auth",
            provider: "openai",
            model: "gpt-5.5",
          }),
        )
        .mockResolvedValueOnce({
          payloads: [{ text: "explicit-fallback-ok" }],
          meta: {
            durationMs: 5,
            agentMeta: { sessionId: "s-explicit-promo", provider: "openai", model: "gpt-5.4" },
          },
        });

      await agentCommand({ message: "hello", sessionKey, model: "openai/gpt-5.5" }, runtime);

      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(2);
      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
      expect(persisted[sessionKey]?.modelOverride).toBeUndefined();
    });
  });

  it("account-only removed pin on a route set to Auto pick does not ask Auto or erase the pin", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:auto-pick-account-only";
      const removedProfile = "anthropic:removed-auto-agent";
      const openaiProfile = "openai:live-key";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-auto-agent",
          updatedAt: Date.now(),
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [openaiProfile]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
        },
        accountPlace: { [openaiProfile]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

      const cfg = {
        agents: {
          defaults: { workspace: path.join(home, "player-one") },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("openai")) {
        upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      recordRemovedAccounts([removedProfile], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({ default: { auto: true, models: ["openai/gpt-5.5"] } });
      flushRouterCaches();

      const autoSpy = vi.spyOn(autoModelRun, "runAutoModel").mockResolvedValue({
        kind: "chosen",
        key: "openai/gpt-5.5",
        provider: "openai",
        model: "gpt-5.5",
        probability: 0.9,
        ranked: [{ key: "openai/gpt-5.5", probability: 0.9 }],
        decidedBy: "openai/gpt-5.5",
        latencyMs: 5,
      });

      let caught: unknown;
      try {
        await agentCommand({ message: "hello", sessionKey }, runtime);
      } catch (err) {
        caught = err;
      }

      expect(autoSpy).not.toHaveBeenCalled();
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      expect(isModelFallbackFailureError(caught) && caught.attempts[0]?.code === REMOVED_ACCOUNT_ERROR_CODE).toBe(true);

      const persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
      expect(persisted[sessionKey]?.modelOverride).toBeUndefined();
      expect(persisted[sessionKey]?.autoModelAsked).toBeUndefined();
      autoSpy.mockRestore();
    });
  });

  it("explicit model on the removed pin's own provider stops instead of using another live account, while explicit model@<live> runs and keeps the pin", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:explicit-same-provider";
      const removedProfile = "anthropic:removed-same-provider";
      const liveSibling = "anthropic:live-sibling";

      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-same-prov",
          updatedAt: Date.now(),
          authProfileOverride: removedProfile,
          authProfileOverrideSource: "user",
        },
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [liveSibling]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
        },
        accountPlace: { [liveSibling]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

      const cfg = {
        agents: {
          defaults: { workspace: path.join(home, "player-one") },
        },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      recordRemovedAccounts([removedProfile], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5"] } });
      flushRouterCaches();

      let caught: unknown;
      try {
        await agentCommand({ message: "hello", sessionKey, model: "anthropic/claude-opus-5-5" }, runtime);
      } catch (err) {
        caught = err;
      }

      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      expect(isModelFallbackFailureError(caught) && caught.attempts[0]?.code === REMOVED_ACCOUNT_ERROR_CODE).toBe(true);
      let persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);

      // Explicit model@<live account> names its own account -> runs on liveSibling and keeps stored pin.
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async () => ({
        payloads: [{ text: "explicit-live-account-ok" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "s-same-prov", provider: "anthropic", model: "claude-opus-5-5" },
        },
      }));

      await agentCommand({ message: "hello", sessionKey, model: `anthropic/claude-opus-5-5@${liveSibling}` }, runtime);

      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      persisted = loadSessionStore(storePath, "test");
      expect(persisted[sessionKey]?.authProfileOverride).toBe(removedProfile);
      expect(persisted[sessionKey]?.authProfileOverrideSource).toBe("user");
    });
  });

  it.each([
    {
      who: "the owner",
      sender: { senderIsOwner: true, ownerAuthoritySource: "connection" as const },
      reads: "Claude · via CLIProxyAPI isn't listed by its router right now.",
    },
    {
      who: "someone else",
      sender: { senderIsOwner: false, ownerAuthoritySource: "none" as const },
      reads: "This account can't be used right now.",
    },
  ])(
    "refuses the picked model, and keeps the pick, when only an account that is only when picked is left while the router doesn't list it ($who asks)",
    async ({ sender, reads }) => {
      await withTempHome(async (home) => {
        const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
        fs.mkdirSync(stateDir, { recursive: true });
        setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
        setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
        setProvidersDbPathForTests(path.join(home, "providers.db"));
        const storePath = path.join(home, "sessions.json");
        const sessionKey = "agent:main:aa:unlisted-pick-alone";
        const picked = "anthropic:via:cliproxy:a1";
        const other = "anthropic:other-key";
        const seed: Record<string, SessionEntry> = {
          [sessionKey]: {
            sessionId: "s-unlisted-alone",
            updatedAt: Date.now(),
            authProfileOverride: picked,
            authProfileOverrideSource: "user",
          },
        };
        fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));
        const cfg = {
          agents: { defaults: { workspace: path.join(home, "player-one") } },
          session: { store: storePath, mainKey: "main" },
        } as PlayerOneConfig;
        if (!getProvider("anthropic")) {
          upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
        }
        vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
        const authStore: authProfilesModule.AuthProfileStore = {
          version: 1,
          profiles: { [other]: { type: "api_key", provider: "anthropic", key: "sk-other" } }, // secret-scan-ok
          accountPlace: { [other]: "not_routable" },
        };
        vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
        authProfilesModule.saveAuthProfileStore(authStore);
        authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
        writeAccountPool({
          id: "default",
          name: "Default Pool",
          isDefault: true,
          accountOrder: [other],
          strategy: { kind: "inherit" },
        });
        writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5"] } });
        flushRouterCaches();
        reconcilePendingRouterDrops({
          connectionProfileId: "cliproxy:default",
          liveProfileIds: new Set(),
          listedIdentities: new Set(),
          newlyMissing: [{ profileId: picked, identityHash: "identity of a1" }],
        });
        vi.mocked(runEmbeddedPiAgent).mockReset();

        const failure = await agentCommand({ message: "hello", sessionKey, ...sender }, runtime).then(
          () => undefined,
          (error: unknown) => error,
        );

        expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
        expect(isModelFallbackFailureError(failure) && failure.attempts[0]?.code).toBe("not_listed_by_router");
        expect(isModelFallbackFailureError(failure) && failure.presentation.message).toBe(reads);
        expect(loadSessionStore(storePath, "test")[sessionKey]).toMatchObject({
          authProfileOverride: picked,
          authProfileOverrideSource: "user",
        });
      });
    },
  );

  it("tells its run which account the route names", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));

      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:route-account";
      const named = "anthropic:named";
      const seed: Record<string, SessionEntry> = {
        [sessionKey]: { sessionId: "s-route-account", updatedAt: Date.now() },
      };
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));
      const cfg = {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      if (!getProvider("anthropic")) {
        upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: { [named]: { type: "api_key", provider: "anthropic", key: "sk-named" } }, // secret-scan-ok
        accountPlace: { [named]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
      writeRoutingTable({ default: { models: [`anthropic/claude-opus-5-5@${named}`] } });
      flushRouterCaches();
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
        payloads: [{ text: "ok" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "s-route-account", provider: "anthropic", model: "claude-opus-5-5" },
        },
      });

      await agentCommand({ message: "hello", sessionKey }, runtime);

      expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]).toMatchObject({
        authProfileId: named,
        routeAccount: { profileId: named },
      });
    });
  });

  it("runs the model that answers for an unlisted pick at its own effort level, and keeps the chat's", async () => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:unlisted-pick-effort";
      const picked = "anthropic:via:cliproxy:a1";
      const other = "openai:other-key";
      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-unlisted-effort",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-5",
          authProfileOverride: picked,
          authProfileOverrideSource: "user",
          thinkingLevel: "low",
        },
      };
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));
      const cfg = {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      for (const id of ["anthropic", "openai"] as const) {
        if (!getProvider(id)) {
          upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
        }
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: { [other]: { type: "api_key", provider: "openai", key: "sk-other" } }, // secret-scan-ok
        accountPlace: { [other]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [other],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({ default: { models: ["openai/gpt-5.5[high]"] } });
      flushRouterCaches();
      reconcilePendingRouterDrops({
        connectionProfileId: "cliproxy:default",
        liveProfileIds: new Set(),
        listedIdentities: new Set(),
        newlyMissing: [{ profileId: picked, identityHash: "identity of a1" }],
      });
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
        payloads: [{ text: "ok" }],
        meta: { durationMs: 5, agentMeta: { sessionId: "s-unlisted-effort", provider: "openai", model: "gpt-5.5" } },
      });

      await agentCommand({ message: "hello", sessionKey }, runtime);

      expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0]).toMatchObject({
        provider: "openai",
        thinkLevel: "high",
      });
      expect(loadSessionStore(storePath, "test")[sessionKey]?.thinkingLevel).toBe("low");
    });
  });

  it.each([
    { what: "an account", model: undefined },
    { what: "a model and an account", model: "claude-opus-5-6" },
  ])(
    "records that another account answers while the router doesn't list the pick of $what, and clears it when it is back",
    async ({ model }) => {
      await withTempHome(async (home) => {
        const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
        fs.mkdirSync(stateDir, { recursive: true });
        setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
        setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
        setProvidersDbPathForTests(path.join(home, "providers.db"));

        const storePath = path.join(home, "sessions.json");
        const sessionKey = "agent:main:aa:unlisted-pick";
        const picked = "anthropic:via:cliproxy:a1";
        const other = "anthropic:other-key";
        const seed: Record<string, SessionEntry> = {
          [sessionKey]: {
            sessionId: "s-unlisted-pick",
            updatedAt: Date.now(),
            ...(model ? { providerOverride: "anthropic", modelOverride: model } : {}),
            authProfileOverride: picked,
            authProfileOverrideSource: "user",
          },
        };
        fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));
        const cfg = {
          agents: { defaults: { workspace: path.join(home, "player-one") } },
          session: { store: storePath, mainKey: "main" },
        } as PlayerOneConfig;
        if (!getProvider("anthropic")) {
          upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
        }
        vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
        const storeAccounts = (ids: string[]) => {
          const authStore: authProfilesModule.AuthProfileStore = {
            version: 1,
            profiles: Object.fromEntries(
              ids.map((id) => [id, { type: "api_key" as const, provider: "anthropic", key: `sk-${id.length}` }]), // secret-scan-ok
            ),
            accountPlace: Object.fromEntries(ids.map((id) => [id, "routable" as const])),
          };
          vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
          authProfilesModule.saveAuthProfileStore(authStore);
          authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
          writeAccountPool({
            id: "default",
            name: "Default Pool",
            isDefault: true,
            accountOrder: ids,
            strategy: { kind: "inherit" },
          });
          flushRouterCaches();
        };
        storeAccounts([other]);
        writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-6"] } });
        flushRouterCaches();
        const listed = (live: string[], missing: string[]) =>
          reconcilePendingRouterDrops({
            connectionProfileId: "cliproxy:default",
            liveProfileIds: new Set(live),
            listedIdentities: new Set(),
            newlyMissing: missing.map((profileId) => ({ profileId, identityHash: "identity of a1" })),
          });
        vi.mocked(runEmbeddedPiAgent).mockReset();
        vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
          payloads: [{ text: "ok" }],
          meta: {
            durationMs: 5,
            agentMeta: { sessionId: "s-unlisted-pick", provider: "anthropic", model: "claude-opus-5-6" },
          },
        });
        const row = () => loadSessionStore(storePath, "test")[sessionKey];

        listed([], [picked]);
        await agentCommand({ message: "hello", sessionKey }, runtime);
        expect(vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0].authProfileId).toBeUndefined();
        expect(row()?.temporaryFallback).toMatchObject({
          active: true,
          fallbackModel: "anthropic/claude-opus-5-6",
          reason: expect.stringContaining("the router doesn't list the account picked for this chat right now"),
        });
        expect(row()?.authProfileOverride).toBe(picked);

        storeAccounts([picked, other]);
        listed([picked], []);
        await agentCommand({ message: "hello", sessionKey }, runtime);
        expect(vi.mocked(runEmbeddedPiAgent).mock.calls[1]?.[0].authProfileId).toBe(picked);
        // A pick with a model of its own is cleared off the turn's path.
        await vi.waitFor(() => expect(row()?.temporaryFallback).toBeUndefined());
      });
    },
  );

  it.each([
    {
      what: "keeps the picked model when the pool's other account serves it",
      other: "anthropic:other-key",
      route: "anthropic/claude-opus-5-6",
      runs: { provider: "anthropic", model: "claude-sonnet-5-6" },
      card: undefined,
    },
    {
      what: "says once in the chat why another model answers when no other account serves the picked one",
      other: "openai:other-key",
      route: "openai/gpt-5.5",
      runs: { provider: "openai", model: "gpt-5.5" },
      card: {
        fromProvider: "anthropic",
        fromModel: "claude-sonnet-5-6",
        toProvider: "openai",
        toModel: "gpt-5.5",
        reason: expect.stringContaining("the router doesn't list the account picked for this chat right now"),
      },
    },
  ])("while the router doesn't list the picked account, $what", async ({ other, route, runs, card }) => {
    await withTempHome(async (home) => {
      const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
      fs.mkdirSync(stateDir, { recursive: true });
      setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      setProvidersDbPathForTests(path.join(home, "providers.db"));
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:unlisted-model";
      const picked = "anthropic:via:cliproxy:a1";
      const seed: Record<string, SessionEntry> = {
        [sessionKey]: {
          sessionId: "s-unlisted-model",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-sonnet-5-6",
          authProfileOverride: picked,
          authProfileOverrideSource: "user",
        },
      };
      fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));
      const cfg = {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
        session: { store: storePath, mainKey: "main" },
      } as PlayerOneConfig;
      const provider = other.split(":")[0];
      if (!getProvider(provider)) {
        upsertProvider({ id: provider, type: provider, enabled: true, discovery: false }, "operator");
      }
      vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: { [other]: { type: "api_key", provider, key: "sk-other" } }, // secret-scan-ok
        accountPlace: { [other]: "routable" },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [other],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({ default: { models: [route] } });
      flushRouterCaches();
      reconcilePendingRouterDrops({
        connectionProfileId: "cliproxy:default",
        liveProfileIds: new Set(),
        listedIdentities: new Set(),
        newlyMissing: [{ profileId: picked, identityHash: "identity of a1" }],
      });
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
        payloads: [{ text: "ok" }],
        meta: { durationMs: 5, agentMeta: { sessionId: "s-unlisted-model", ...runs } },
      });

      await agentCommand({ message: "hello", sessionKey }, runtime);
      await agentCommand({ message: "again", sessionKey }, runtime);

      const [first, second] = vi.mocked(runEmbeddedPiAgent).mock.calls.map(([run]) => run);
      expect(first).toMatchObject(runs);
      expect(second).toMatchObject(runs);
      if (card) {
        expect(first?.preDispatchFallbackTransition).toMatchObject(card);
      } else {
        expect(first?.preDispatchFallbackTransition).toBeUndefined();
      }
      expect(second?.preDispatchFallbackTransition).toBeUndefined();
      expect(loadSessionStore(storePath, "test")[sessionKey]).toMatchObject({
        modelOverride: "claude-sonnet-5-6",
        authProfileOverride: picked,
      });
    });
  });
});

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import openaiPlugin from "../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { withTempHome } from "../../test/helpers/temp-home.js";
import "../cron/isolated-agent.mocks.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import * as authProfilesModule from "../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import { FailoverError } from "../agents/failover-error.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import * as modelSelectionModule from "../agents/model-selection.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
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
useBundledProviderPlugins([anthropicPlugin, openaiPlugin]);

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

describe("agentCommand explicit per-run model override never promotes fallback onto the chat", () => {
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    vi.clearAllMocks();
    clearSessionStoreCacheForTest();
    vi.mocked(loadModelCatalog).mockResolvedValue([
      { provider: "openai", id: "gpt-5.5", name: "GPT-5.5", contextWindow: 128_000 },
      { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 200_000 },
    ]);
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

  function seedEnv(home: string, sessionKey: string, entry: SessionEntry) {
    const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
    fs.mkdirSync(stateDir, { recursive: true });
    setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    setProvidersDbPathForTests(path.join(home, "providers.db"));

    if (!getProvider("anthropic")) {
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    }
    if (!getProvider("openai")) {
      upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
    }

    const storePath = path.join(home, "sessions.json");
    fs.writeFileSync(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2));

    const cfg = {
      agents: { defaults: { workspace: path.join(home, "player-one") } },
      session: { store: storePath, mainKey: "main" },
    } as PlayerOneConfig;
    vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);

    const authStore: authProfilesModule.AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:key": { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok: inert fixture
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-ant" }, // secret-scan-ok: inert fixture
      },
      accountPlace: { "openai:key": "routable", "anthropic:key": "routable" },
      order: { openai: ["openai:key"], anthropic: ["anthropic:key"] },
    };
    vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
    authProfilesModule.saveAuthProfileStore(authStore);
    authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:key", "anthropic:key"],
      strategy: { kind: "inherit" },
    });
    writeRoutingTable({
      default: { models: ["openai/gpt-5.5", "anthropic/claude-opus-5-5"] },
    });
    flushRouterCaches();
    return { storePath };
  }

  it("does not save the fallback model onto an unpinned chat when the run names its own model override", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:aa:explicit-override-fallback";
      const { storePath } = seedEnv(home, sessionKey, {
        sessionId: "s-explicit-override",
        updatedAt: Date.now(),
      });

      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async () => {
        throw new FailoverError("billing failure", {
          reason: "billing",
          provider: "openai",
          model: "gpt-5.5",
        });
      });
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "fallback answered" }],
        meta: {
          durationMs: 10,
          agentMeta: { sessionId: "s-explicit-override", provider: "anthropic", model: "claude-opus-5-5" },
        },
      } as never);

      await agentCommand(
        {
          message: "hello",
          sessionKey,
          model: "openai/gpt-5.5",
          allowModelOverride: true,
        },
        runtime,
      );

      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(2);
      const persisted = loadSessionStore(storePath, "test")[sessionKey];
      expect(persisted?.providerOverride).toBeUndefined();
      expect(persisted?.modelOverride).toBeUndefined();
      expect(persisted?.modelPromotedFrom).toBeUndefined();
    });
  });

  it("control: an ordinary agentCommand run without an explicit model override still promotes the fallback onto an unpinned chat", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:aa:ordinary-fallback";
      const { storePath } = seedEnv(home, sessionKey, {
        sessionId: "s-ordinary-fallback",
        updatedAt: Date.now(),
      });

      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async () => {
        throw new FailoverError("billing failure", {
          reason: "billing",
          provider: "openai",
          model: "gpt-5.5",
        });
      });
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "fallback answered" }],
        meta: {
          durationMs: 10,
          agentMeta: { sessionId: "s-ordinary-fallback", provider: "anthropic", model: "claude-opus-5-5" },
        },
      } as never);

      await agentCommand({ message: "hello", sessionKey }, runtime);

      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(2);
      const persisted = loadSessionStore(storePath, "test")[sessionKey];
      expect(persisted?.providerOverride).toBe("anthropic");
      expect(persisted?.modelOverride).toBe("claude-opus-5-5");
      expect(persisted?.modelPromotedFrom).toBe("openai/gpt-5.5");
    });
  });

  it("keeps a person's pinned account intact when a run names its own model on another provider", async () => {
    await withTempHome(async (home) => {
      const sessionKey = "agent:main:aa:explicit-other-provider-acct";
      const { storePath } = seedEnv(home, sessionKey, {
        sessionId: "s-explicit-other-provider",
        updatedAt: Date.now(),
        authProfileOverride: "anthropic:key",
        authProfileOverrideSource: "user",
      });

      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "openai answered" }],
        meta: {
          durationMs: 10,
          agentMeta: { sessionId: "s-explicit-other-provider", provider: "openai", model: "gpt-5.5" },
        },
      } as never);

      await agentCommand(
        {
          message: "hello",
          sessionKey,
          model: "openai/gpt-5.5",
          allowModelOverride: true,
        },
        runtime,
      );

      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      const persisted = loadSessionStore(storePath, "test")[sessionKey];
      expect(persisted?.authProfileOverride).toBe("anthropic:key");
      expect(persisted?.authProfileOverrideSource).toBe("user");
    });
  });
});

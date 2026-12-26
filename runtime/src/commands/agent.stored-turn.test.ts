/** A stored message answered on one account (`AgentCommandOpts.storedTurn`), as the press on a failed message's card runs it. */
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
import { onAgentEvent } from "../infra/agent-events.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { CommandLaneCancelledError, GatewayDrainingError, isCommandLaneCancelled } from "../process/command-queue.js";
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

describe("agentCommand on a stored message held to one account", () => {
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
        "openai:family": { type: "api_key", provider: "openai", key: "sk-family" }, // secret-scan-ok: inert fixture
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-ant" }, // secret-scan-ok: inert fixture
      },
      accountPlace: { "openai:key": "routable", "openai:family": "routable", "anthropic:key": "routable" },
      order: { openai: ["openai:key", "openai:family"], anthropic: ["anthropic:key"] },
    };
    vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
    authProfilesModule.saveAuthProfileStore(authStore);
    authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:key", "openai:family", "anthropic:key"],
      strategy: { kind: "inherit" },
    });
    writeRoutingTable({
      default: { models: ["openai/gpt-5.5", "anthropic/claude-opus-5-5"] },
    });
    flushRouterCaches();
    return { storePath };
  }

  const KEY = "agent:main:aa:stored-turn";
  const answered = {
    payloads: [{ text: "answered" }],
    meta: { durationMs: 10, agentMeta: { sessionId: "s-stored", provider: "openai", model: "gpt-5.5" } },
  };

  function answerStored(model = "gpt-5.5@openai:family", nothingLeft = true) {
    return agentCommand(
      {
        message: "hello",
        sessionKey: KEY,
        provider: "openai",
        model,
        allowModelOverride: true,
        inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
        storedTurn: {
          onlyAccount: { profileId: "openai:family" },
          stillWaits: async () => undefined,
          beforeSummary: async () => undefined,
          nothingLeft: () => nothingLeft,
        },
      },
      runtime,
    );
  }

  it("continues the message on that account and leaves the chat's own choice alone", async () => {
    await withTempHome(async (home) => {
      const { storePath } = seedEnv(home, KEY, {
        sessionId: "s-stored",
        updatedAt: Date.now(),
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
        authProfileOverride: "anthropic:key",
        authProfileOverrideSource: "user",
      });
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce(answered as never);

      await answerStored();

      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
      const run = vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0];
      expect(run).toMatchObject({
        provider: "openai",
        model: "gpt-5.5",
        authProfileId: "openai:family",
        allowedProfileIds: ["openai:family"],
        onlyAccountId: "openai:family",
        resumeFailedTurn: true,
        acceptsModelSwitch: false,
        keepSessionAccount: true,
      });
      expect(run?.callerHasFallbacks).toBeUndefined();
      expect(run?.beforeSessionAccess).toBeTypeOf("function");
      expect(loadSessionStore(storePath, "test")[KEY]).toMatchObject({
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
        authProfileOverride: "anthropic:key",
      });
    });
  });

  it("ends with that account's failure and asks no other account or model", async () => {
    await withTempHome(async (home) => {
      seedEnv(home, KEY, { sessionId: "s-stored", updatedAt: Date.now() });
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockRejectedValue(
        new FailoverError("at its limit", {
          reason: "rate_limit",
          provider: "openai",
          model: "gpt-5.5",
          profileId: "openai:family",
        }),
      );

      await expect(answerStored()).rejects.toThrow();

      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
    });
  });

  it("says to send the message again when a restart refuses the run before it did anything", async () => {
    await withTempHome(async (home) => {
      seedEnv(home, KEY, { sessionId: "s-stored", updatedAt: Date.now() });
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockRejectedValueOnce(new GatewayDrainingError());

      await expect(answerStored()).rejects.toMatchObject({
        attempts: [{ reason: "gateway_restarting", nothingRan: true, messageHeld: false }],
      });
    });
  });

  it("ends as replaced, with no other try, when a newer message came first", async () => {
    await withTempHome(async (home) => {
      seedEnv(home, KEY, { sessionId: "s-stored", updatedAt: Date.now() });
      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockRejectedValue(new CommandLaneCancelledError("a newer message"));

      const phases: unknown[] = [];
      const stop = onAgentEvent((event) => {
        if (event.stream === "lifecycle") {
          phases.push(event.data.phase);
        }
      });
      await expect(answerStored()).rejects.toSatisfy(isCommandLaneCancelled);
      await expect(answerStored(undefined, false)).rejects.toSatisfy(isCommandLaneCancelled);
      stop();

      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(2);
      // With nothing sent its caller says so, on the card; otherwise the chat gets the failure.
      expect(phases).toEqual(["end", "error"]);
    });
  });

  it("starts nothing when the model names another account or none", async () => {
    await withTempHome(async (home) => {
      seedEnv(home, KEY, { sessionId: "s-stored", updatedAt: Date.now() });
      vi.mocked(runEmbeddedPiAgent).mockReset();

      await expect(answerStored("gpt-5.5@openai:key")).rejects.toThrow("has to name that account");
      await expect(answerStored("gpt-5.5")).rejects.toThrow("has to name that account");

      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
    });
  });
});

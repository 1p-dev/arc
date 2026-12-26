import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import openaiPlugin from "../../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { withTempHome } from "../../../test/helpers/temp-home.js";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import * as authProfilesModule from "../../agents/auth-profiles.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { FailoverError } from "../../agents/failover-error.js";
import { loadModelCatalog } from "../../agents/model-catalog.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  clearSessionStoreCacheForTest,
  loadSessionStore,
  resolveMainSessionKey,
  updateSessionStoreEntry,
  type SessionEntry,
} from "../../config/sessions.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { runSentryOnce } from "../../infra/sentry-runner.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { settleOffPathEntryWrites } from "../../sessions/off-path-entry-writes.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { getReplyFromConfig } from "../reply.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, openaiPlugin]);

const piEmbeddedMock = vi.hoisted(() => ({
  abortEmbeddedPiRun: vi.fn().mockReturnValue(false),
  runEmbeddedPiAgent: vi.fn(),
  queueEmbeddedPiMessage: vi.fn().mockReturnValue(false),
  resolveEmbeddedSessionLane: (key: string) => `session:${key.trim() || "main"}`,
  isEmbeddedPiRunActive: vi.fn().mockReturnValue(false),
  isEmbeddedPiRunStreaming: vi.fn().mockReturnValue(false),
}));

vi.mock("../../agents/pi-embedded.js", () => piEmbeddedMock);
vi.mock("../../agents/model-catalog.js", () => ({
  loadModelCatalog: vi.fn(),
}));
vi.mock("../../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloads: vi.fn().mockResolvedValue(undefined),
}));

const OPENAI_KEY = "openai:live-key";
const ANTHROPIC_USER_KEY = "anthropic:user-work";

function setupTelegramPlugin(): void {
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "telegram",
        plugin: {
          id: "telegram",
          meta: { id: "telegram", label: "Telegram", selectionLabel: "Telegram", docsPath: "", blurb: "" },
          capabilities: { chatTypes: ["direct"] },
          config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
          outbound: {
            deliveryMode: "direct",
            resolveTarget: ({ to }: { to?: string }) => ({ ok: true, to: to ?? "+2000" }),
          },
          heartbeat: {
            checkReady: async () => ({ ok: true }),
          },
        } as never,
        source: "test",
      },
    ]),
  );
}

function seedHeartbeatEnv(params: {
  home: string;
  entry: SessionEntry;
  sentryModel?: string;
  routingModels?: string[];
}) {
  const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(params.home, ".1p");
  fs.mkdirSync(stateDir, { recursive: true });
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  setProvidersDbPathForTests(path.join(params.home, "providers.db"));

  if (!getProvider("anthropic")) {
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
  }
  if (!getProvider("openai")) {
    upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
  }

  const workspace = path.join(params.home, "player-one");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "HEARTBEAT.md"), "- Check status\n", "utf-8");

  const storePath = path.join(params.home, "sessions.json");
  const cfg = {
    agents: {
      defaults: {
        workspace,
        sentry: {
          every: "5m",
          target: "telegram",
          ...(params.sentryModel ? { model: params.sentryModel } : {}),
        },
      },
    },
    channels: { telegram: { allowFrom: ["*"] } },
    session: { store: storePath, mainKey: "main" },
  } as PlayerOneConfig;
  const sessionKey = resolveMainSessionKey(cfg);
  fs.writeFileSync(storePath, JSON.stringify({ [sessionKey]: params.entry }, null, 2));

  const authStore: authProfilesModule.AuthProfileStore = {
    version: 1,
    profiles: {
      [OPENAI_KEY]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok: inert fixture
      [ANTHROPIC_USER_KEY]: { type: "api_key", provider: "anthropic", key: "sk-ant" }, // secret-scan-ok: inert fixture
    },
    accountPlace: { [OPENAI_KEY]: "routable", [ANTHROPIC_USER_KEY]: "routable" },
    order: { openai: [OPENAI_KEY], anthropic: [ANTHROPIC_USER_KEY] },
  };
  authProfilesModule.saveAuthProfileStore(authStore);
  authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

  writeAccountPool({
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: [OPENAI_KEY, ANTHROPIC_USER_KEY],
    strategy: { kind: "inherit" },
  });
  writeRoutingTable({
    default: { models: params.routingModels ?? ["openai/gpt-5.5", "anthropic/claude-opus-5-5"] },
  });
  flushRouterCaches();
  setupTelegramPlugin();
  return { cfg, storePath, sessionKey };
}

describe("heartbeat turns never overwrite a chat's saved model, pinned account, or fallback notice", () => {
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

  it("does not save a fallback model or fallback notice onto an unpinned chat when a heartbeat with sentry.model falls back", async () => {
    await withTempHome(async (home) => {
      const { cfg, storePath, sessionKey } = seedHeartbeatEnv({
        home,
        sentryModel: "openai/gpt-5.5",
        entry: {
          sessionId: "s-hb-unpinned",
          updatedAt: Date.now(),
          lastChannel: "telegram",
          lastTo: "+2000",
        },
      });

      piEmbeddedMock.runEmbeddedPiAgent.mockReset();
      piEmbeddedMock.runEmbeddedPiAgent.mockImplementationOnce(async () => {
        throw new FailoverError("billing failure", {
          reason: "billing",
          provider: "openai",
          model: "gpt-5.5",
        });
      });
      piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
        payloads: [{ text: "HEARTBEAT_OK" }],
        meta: { agentMeta: { provider: "anthropic", model: "claude-opus-5-5" } },
      });

      await runSentryOnce({
        cfg,
        deps: { getQueueSize: () => 0, nowMs: () => Date.UTC(2026, 11, 22, 6, 0, 0) },
      });

      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(2);
      const persisted = loadSessionStore(storePath, "test")[sessionKey];
      expect(persisted?.providerOverride).toBeUndefined();
      expect(persisted?.modelOverride).toBeUndefined();
      expect(persisted?.modelPromotedFrom).toBeUndefined();
      expect(persisted?.fallbackNoticeSelectedModel).toBeUndefined();
      expect(persisted?.fallbackNoticeActiveModel).toBeUndefined();
      expect(persisted?.fallbackNoticeReason).toBeUndefined();
      expect(persisted?.temporaryFallback).toBeUndefined();
    });
  });

  it("keeps a chat's picked model and pinned account intact and leaves no fallback notice after a heartbeat fallback", async () => {
    await withTempHome(async (home) => {
      const { cfg, storePath, sessionKey } = seedHeartbeatEnv({
        home,
        sentryModel: "openai/gpt-5.5",
        entry: {
          sessionId: "s-hb-pinned",
          updatedAt: Date.now(),
          lastChannel: "telegram",
          lastTo: "+2000",
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-5",
          authProfileOverride: ANTHROPIC_USER_KEY,
          authProfileOverrideSource: "user",
        },
      });

      piEmbeddedMock.runEmbeddedPiAgent.mockReset();
      piEmbeddedMock.runEmbeddedPiAgent.mockImplementationOnce(async () => {
        throw new FailoverError("billing failure", {
          reason: "billing",
          provider: "openai",
          model: "gpt-5.5",
        });
      });
      piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
        payloads: [{ text: "HEARTBEAT_OK" }],
        meta: { agentMeta: { provider: "anthropic", model: "claude-opus-5-5" } },
      });

      await runSentryOnce({
        cfg,
        deps: { getQueueSize: () => 0, nowMs: () => Date.UTC(2026, 11, 22, 6, 5, 0) },
      });

      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(2);
      const persisted = loadSessionStore(storePath, "test")[sessionKey];
      expect(persisted?.providerOverride).toBe("anthropic");
      expect(persisted?.modelOverride).toBe("claude-opus-5-5");
      expect(persisted?.authProfileOverride).toBe(ANTHROPIC_USER_KEY);
      expect(persisted?.authProfileOverrideSource).toBe("user");
      expect(persisted?.fallbackNoticeSelectedModel).toBeUndefined();
      expect(persisted?.fallbackNoticeActiveModel).toBeUndefined();
      expect(persisted?.temporaryFallback).toBeUndefined();
    });
  });

  it("does not clear a person's pinned account when a heartbeat without sentry.model runs on another provider", async () => {
    await withTempHome(async (home) => {
      const { cfg, storePath, sessionKey } = seedHeartbeatEnv({
        home,
        routingModels: ["openai/gpt-5.5", "anthropic/claude-opus-5-5"],
        entry: {
          sessionId: "s-hb-acct-pin",
          updatedAt: Date.now(),
          lastChannel: "telegram",
          lastTo: "+2000",
          authProfileOverride: ANTHROPIC_USER_KEY,
          authProfileOverrideSource: "user",
        },
      });

      piEmbeddedMock.runEmbeddedPiAgent.mockReset();
      piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
        payloads: [{ text: "HEARTBEAT_OK" }],
        meta: { agentMeta: { provider: "openai", model: "gpt-5.5" } },
      });

      await runSentryOnce({
        cfg,
        deps: { getQueueSize: () => 0, nowMs: () => Date.UTC(2026, 11, 22, 6, 10, 0) },
      });

      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
      const persisted = loadSessionStore(storePath, "test")[sessionKey];
      expect(persisted?.authProfileOverride).toBe(ANTHROPIC_USER_KEY);
      expect(persisted?.authProfileOverrideSource).toBe("user");
    });
  });

  it("control: an ordinary turn in an unpinned chat still promotes the working fallback model", async () => {
    await withTempHome(async (home) => {
      const { cfg, storePath, sessionKey } = seedHeartbeatEnv({
        home,
        entry: {
          sessionId: "s-ordinary-unpinned",
          updatedAt: Date.now(),
          lastChannel: "telegram",
          lastTo: "+2000",
        },
      });

      piEmbeddedMock.runEmbeddedPiAgent.mockReset();
      piEmbeddedMock.runEmbeddedPiAgent.mockImplementationOnce(async () => {
        throw new FailoverError("billing failure", {
          reason: "billing",
          provider: "openai",
          model: "gpt-5.5",
        });
      });
      piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
        payloads: [{ text: "fallback answered" }],
        meta: { agentMeta: { provider: "anthropic", model: "claude-opus-5-5" } },
      });

      await getReplyFromConfig(
        {
          Body: "hello",
          From: "telegram:12345",
          To: "telegram:bot",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        {},
        cfg,
      );

      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(2);
      const persisted = loadSessionStore(storePath, "test")[sessionKey];
      expect(persisted?.providerOverride).toBe("anthropic");
      expect(persisted?.modelOverride).toBe("claude-opus-5-5");
      expect(persisted?.modelPromotedFrom).toBe("openai/gpt-5.5");
    });
  });

  it("does not lazily repin a chat whose pinned account is switched off during a heartbeat (with or without sentry.model), while an ordinary turn moves it", async () => {
    await withTempHome(async (home) => {
      const { cfg, storePath, sessionKey } = seedHeartbeatEnv({
        home,
        sentryModel: "openai/gpt-5.5",
        routingModels: ["openai/gpt-6-sol", "anthropic/claude-opus-5-5"],
        entry: {
          sessionId: "s-hb-disabled-pin",
          updatedAt: Date.now(),
          lastChannel: "telegram",
          lastTo: "+2000",
          providerOverride: "anthropic",
          modelOverride: "claude-opus-5-5",
          authProfileOverride: ANTHROPIC_USER_KEY,
          authProfileOverrideSource: "user",
        },
      });
      // Switch off the chat's pinned Anthropic account while OpenAI remains active.
      const disabledStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [OPENAI_KEY]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok: inert fixture
          [ANTHROPIC_USER_KEY]: { type: "api_key", provider: "anthropic", key: "sk-ant" }, // secret-scan-ok: inert fixture
        },
        operatorDisabled: {
          [ANTHROPIC_USER_KEY]: { setAt: Date.now(), note: "operator disabled" },
        },
        accountPlace: { [OPENAI_KEY]: "routable", [ANTHROPIC_USER_KEY]: "routable" },
        order: { openai: [OPENAI_KEY], anthropic: [ANTHROPIC_USER_KEY] },
      };
      authProfilesModule.saveAuthProfileStore(disabledStore);
      authProfilesModule.saveAuthProfileStore(disabledStore, resolveAgentDir(cfg, "main"));
      flushRouterCaches();

      // 1. Heartbeat WITH sentry.model.
      piEmbeddedMock.runEmbeddedPiAgent.mockReset();
      piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
        payloads: [{ text: "HEARTBEAT_OK" }],
        meta: { agentMeta: { provider: "openai", model: "gpt-5.5" } },
      });
      await runSentryOnce({
        cfg,
        deps: { getQueueSize: () => 0, nowMs: () => Date.UTC(2026, 11, 22, 6, 15, 0) },
      });
      await settleOffPathEntryWrites();
      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
      const afterWithModel = loadSessionStore(storePath, "test")[sessionKey];
      expect(afterWithModel?.providerOverride).toBe("anthropic");
      expect(afterWithModel?.modelOverride).toBe("claude-opus-5-5");
      expect(afterWithModel?.authProfileOverride).toBe(ANTHROPIC_USER_KEY);
      expect(afterWithModel?.repinNotice).toBeUndefined();

      // 2. Heartbeat WITHOUT sentry.model.
      const cfgNoSentryModel: PlayerOneConfig = {
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: {
            ...cfg.agents?.defaults,
            sentry: { every: "5m", target: "telegram" },
          },
        },
      };
      piEmbeddedMock.runEmbeddedPiAgent.mockReset();
      piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
        payloads: [{ text: "HEARTBEAT_OK" }],
        meta: { agentMeta: { provider: "openai", model: "gpt-5.5" } },
      });
      await runSentryOnce({
        cfg: cfgNoSentryModel,
        deps: { getQueueSize: () => 0, nowMs: () => Date.UTC(2026, 11, 22, 6, 20, 0) },
      });
      await settleOffPathEntryWrites();
      expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
      const afterWithoutModel = loadSessionStore(storePath, "test")[sessionKey];
      expect(afterWithoutModel?.providerOverride).toBe("anthropic");
      expect(afterWithoutModel?.modelOverride).toBe("claude-opus-5-5");
      expect(afterWithoutModel?.authProfileOverride).toBe(ANTHROPIC_USER_KEY);
      expect(afterWithoutModel?.repinNotice).toBeUndefined();

      // 3. Control: an ordinary turn lazily repins the chat to openai/gpt-6-sol.
      piEmbeddedMock.runEmbeddedPiAgent.mockReset();
      piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
        payloads: [{ text: "ordinary answered" }],
        meta: { agentMeta: { provider: "openai", model: "gpt-5.5" } },
      });
      await getReplyFromConfig(
        {
          Body: "hello",
          From: "telegram:12345",
          To: "telegram:bot",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
        },
        {},
        cfgNoSentryModel,
      );
      await settleOffPathEntryWrites();
      const afterOrdinary = loadSessionStore(storePath, "test")[sessionKey];
      expect(afterOrdinary?.providerOverride).toBe("openai");
      expect(afterOrdinary?.modelOverride).toBe("gpt-6-sol");
      expect(afterOrdinary?.repinNotice).toBeDefined();
    });
  });

  it("emits no fallback lifecycle event on a heartbeat fallback and no fallback_cleared on a clean heartbeat while keeping a saved fallback notice", async () => {
    await withTempHome(async (home) => {
      const { cfg, storePath, sessionKey } = seedHeartbeatEnv({
        home,
        sentryModel: "openai/gpt-5.5",
        entry: {
          sessionId: "s-hb-events",
          updatedAt: Date.now(),
          lastChannel: "telegram",
          lastTo: "+2000",
        },
      });

      const lifecyclePhases: string[] = [];
      const unsub = onAgentEvent((evt) => {
        if (evt.stream === "lifecycle" && typeof evt.data?.phase === "string") {
          lifecyclePhases.push(evt.data.phase);
        }
      });

      try {
        // 1. Heartbeat that falls back emits no "fallback" lifecycle event.
        piEmbeddedMock.runEmbeddedPiAgent.mockReset();
        piEmbeddedMock.runEmbeddedPiAgent.mockImplementationOnce(async () => {
          throw new FailoverError("billing failure", {
            reason: "billing",
            provider: "openai",
            model: "gpt-5.5",
          });
        });
        piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
          payloads: [{ text: "HEARTBEAT_OK" }],
          meta: { agentMeta: { provider: "anthropic", model: "claude-opus-5-5" } },
        });
        await runSentryOnce({
          cfg,
          deps: { getQueueSize: () => 0, nowMs: () => Date.UTC(2026, 11, 22, 6, 25, 0) },
        });
        expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(2);
        expect(lifecyclePhases).not.toContain("fallback");

        // 2. Clean heartbeat on a chat with an existing saved fallback notice emits no "fallback_cleared" and keeps the notice.
        await updateSessionStoreEntry({
          storePath,
          sessionKey,
          update: async () => ({
            fallbackNoticeSelectedModel: "anthropic/claude-opus-5-5",
            fallbackNoticeActiveModel: "openai/gpt-5.5",
            fallbackNoticeReason: "rate_limit",
            temporaryFallback: {
              active: true,
              pinnedModel: "anthropic/claude-opus-5-5",
              fallbackModel: "openai/gpt-5.5",
              reason: "rate_limit",
            },
          }),
        });
        lifecyclePhases.length = 0;

        piEmbeddedMock.runEmbeddedPiAgent.mockReset();
        piEmbeddedMock.runEmbeddedPiAgent.mockResolvedValueOnce({
          payloads: [{ text: "HEARTBEAT_OK" }],
          meta: { agentMeta: { provider: "openai", model: "gpt-5.5" } },
        });
        await runSentryOnce({
          cfg,
          deps: { getQueueSize: () => 0, nowMs: () => Date.UTC(2026, 11, 22, 6, 30, 0) },
        });
        expect(piEmbeddedMock.runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
        expect(lifecyclePhases).not.toContain("fallback_cleared");
        const afterCleanHb = loadSessionStore(storePath, "test")[sessionKey];
        expect(afterCleanHb?.fallbackNoticeSelectedModel).toBe("anthropic/claude-opus-5-5");
        expect(afterCleanHb?.fallbackNoticeActiveModel).toBe("openai/gpt-5.5");
        expect(afterCleanHb?.temporaryFallback?.active).toBe(true);
      } finally {
        unsub();
      }
    });
  });
});

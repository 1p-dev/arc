import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../extensions/cliproxy/src/virtual-account-adapter.js";
import { realCatalogue } from "../../test/helpers/models.js";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import { withTempHome as withTempHomeBase } from "../../test/helpers/temp-home.js";
import "../cron/isolated-agent.mocks.js";
import { __testing as acpManagerTesting } from "../acp/control-plane/manager.js";
import { resolveAgentDir, resolveSessionAgentId } from "../agents/agent-scope.js";
import * as authProfilesModule from "../agents/auth-profiles.js";
import * as placeSessionAccountModule from "../agents/auth-profiles/place-session-account.js";
import { RecentPlacements } from "../agents/auth-profiles/placement-recent.js";
import * as autoModelAvailableModule from "../agents/auto-model/available.js";
import * as autoModelRunModule from "../agents/auto-model/run.js";
import * as cliRunnerModule from "../agents/cli-runner.js";
import { updateSessionStoreAfterAgentRun } from "../agents/command/session-store.js";
import { resolveSession } from "../agents/command/session.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "../agents/context-cache.js";
import { FailoverError } from "../agents/failover-error.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import { ModelFallbackFailureError, NO_ROUTABLE_MODEL_TITLE } from "../agents/model-fallback-failure.js";
import * as modelFallbackModule from "../agents/model-fallback.js";
import * as modelSelectionModule from "../agents/model-selection.js";
import * as compactModule from "../agents/pi-embedded-runner/compact.js";
import { ModelSwitchRequest } from "../agents/pi-embedded-runner/run/model-switch-seam.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { applyPlayerOnePlanModel } from "../agents/providers/player-one-plan-models.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../agents/providers/virtual-account-adapter.js";
import { __testing as decisionLogTesting } from "../agents/routing/decision-log.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool } from "../agents/routing/pools-store.js";
import * as routerModule from "../agents/routing/router.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { flagModelUnavailable, writeRoutingTable } from "../agents/routing/store.js";
import {
  beginVoiceRoutingSession,
  noteVoiceRoutingModelSelection,
  resetVoiceRoutingSessionsForTests,
} from "../agents/routing/voice-session.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import { buildWorkspaceSkillSnapshot } from "../agents/skills.js";
import { getSkillsSnapshotVersion } from "../agents/skills/refresh.js";
import {
  resetModelFallbackFixture,
  seedConnectedRoutingDefaultChain,
  seedRoutingDefaultChain,
} from "../agents/test-helpers/model-fallback-config-fixture.js";
import * as workspaceModule from "../agents/workspace.js";
import * as memoryReminderModule from "../auto-reply/reply/agent-runner-memory.js";
import { curatedEffortSpec, curatedSuccessor } from "../catalog/curated-models.js";
import { clampEffortLevel } from "../catalog/effort-ladder.js";
import {
  closeChatCatalogDbForTests,
  ensureBoundChatSessionIdentity,
  getChat,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
  transitionChatSessionIdentity,
} from "../chat-catalog/store.js";
import * as commandSecretGatewayModule from "../cli/command-secret-gateway.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import {
  clearSessionStoreCacheForTest,
  loadSessionStore,
  mutateSessionStoreEntry,
  updateSessionStoreEntry,
  type SessionEntry,
} from "../config/sessions.js";
import * as sessionPathsModule from "../config/sessions/paths.js";
import { ensureSessionTranscriptHeader } from "../config/sessions/transcript.js";
import { createEngramLaunchAdmission } from "../engram/admission.js";
import { ENGRAM_EMBEDDED_RUNTIME_REQUIRED_ERROR } from "../engram/runtime-policy.js";
import { claimNextEngram, enqueueEngram, importLegacyEngramSettings, prepareEngramLaunch } from "../engram/store.js";
import { ensurePassthroughSessionGenerationIdentity } from "../gateway/passthrough-session-identity.js";
import {
  appendInjectedAssistantMessageToTranscript,
  appendInjectedUserMessageToTranscript,
} from "../gateway/server-methods/chat-transcript-inject.js";
import { readSessionMessages } from "../gateway/session-utils.fs.js";
import {
  emitAgentEvent,
  getAgentRunContext,
  onAgentEvent,
  resetAgentEventsForTest,
  resetAgentRunContextForTest,
} from "../infra/agent-events.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { buildOutboundSessionContext } from "../infra/outbound/session-context.js";
import {
  enqueueSystemEvent,
  peekSystemEventEntries,
  peekSystemEvents,
  resetSystemEventsForTest,
} from "../infra/system-events.js";
import * as memorySystemsModule from "../knowledge/memory-systems.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { CommandLaneClearedError, CommandLaneWithdrawnError, GatewayDrainingError } from "../process/command-queue.js";
import { resolveProjectSkillLibraryRoot } from "../projects/skills-store.js";
import { createProject, setSessionProjectId } from "../projects/store.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";
import { onSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { onSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import { agentCommand, agentCommandFromIngress } from "./agent.js";

vi.mock("../logging/subsystem.js", () => {
  const createMockLogger = () => ({
    subsystem: "test",
    isEnabled: vi.fn(() => true),
    trace: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
    raw: vi.fn(),
    child: vi.fn(() => createMockLogger()),
  });
  return {
    createSubsystemLogger: vi.fn(() => createMockLogger()),
  };
});

vi.mock("../agents/auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/auth-profiles.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: vi.fn(() => ({ version: 1, profiles: {} })),
  };
});

// The placer reads the held usage snapshot and the process's recent placements,
// neither of which a test can steer. A case that sets `placementSeam.deps`
// hands its own to the real settleSessionAccount; every other case runs it as
// it is.
const placementSeam = vi.hoisted(() => ({
  deps: undefined as import("../agents/auth-profiles/place-session-account.js").SessionPlacementDeps | undefined,
}));

vi.mock("../agents/auth-profiles/place-session-account.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/auth-profiles/place-session-account.js")>();
  return {
    ...actual,
    settleSessionAccount: vi.fn((params: Parameters<typeof actual.settleSessionAccount>[0]) =>
      actual.settleSessionAccount(placementSeam.deps ? { ...params, deps: placementSeam.deps } : params),
    ),
  };
});

vi.mock("../agents/auth-profiles/place-moving-session.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/auth-profiles/place-moving-session.js")>();
  return {
    ...actual,
    settleSessionAccountForTurn: vi.fn((params: Parameters<typeof actual.settleSessionAccountForTurn>[0]) =>
      actual.settleSessionAccountForTurn(placementSeam.deps ? { ...params, deps: placementSeam.deps } : params),
    ),
  };
});

vi.mock("../agents/workspace.js", async (importOriginal) => {
  // The real module's constants (file names such as DEFAULT_ROLE_FILENAME)
  // stay, so a module that imports one more of them still loads; only the
  // directory and its creation are stubbed.
  const actual = await importOriginal<typeof import("../agents/workspace.js")>();
  const resolveDefaultAgentWorkspaceDir = () => "/tmp/player-one-workspace";
  return {
    ...actual,
    DEFAULT_AGENT_WORKSPACE_DIR: "/tmp/player-one-workspace",
    DEFAULT_AGENTS_FILENAME: "AGENTS.md",
    resolveDefaultAgentWorkspaceDir,
    ensureAgentWorkspace: vi.fn(async ({ dir }: { dir: string }) => ({ dir })),
  };
});

vi.mock("../auto-reply/reply/agent-runner-memory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auto-reply/reply/agent-runner-memory.js")>();
  return {
    ...actual,
    runMemoryReminderIfNeeded: vi.fn(actual.runMemoryReminderIfNeeded),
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

const configSpy = vi.spyOn(configModule, "loadConfig");
const readConfigFileSnapshotForWriteSpy = vi.spyOn(configModule, "readConfigFileSnapshotForWrite");
const setRuntimeConfigSnapshotSpy = vi.spyOn(configModule, "setRuntimeConfigSnapshot");
const runCliAgentSpy = vi.spyOn(cliRunnerModule, "runCliAgent");

async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  return withTempHomeBase(fn, { prefix: "player-one-agent-" });
}

const CONNECTED_IN_MOCK_CONFIG = ["anthropic", "openai"];

/** The providers an agent-defaults override names, in its model or its models map. */
function providersNamedBy(overrides: { model?: unknown; models?: Record<string, unknown> } | undefined): string[] {
  const model = overrides?.model;
  const refs = [
    ...Object.keys(overrides?.models ?? {}),
    ...(typeof model === "string" ? [model] : []),
    ...(model && typeof model === "object"
      ? [(model as { primary?: string }).primary ?? "", ...((model as { fallbacks?: string[] }).fallbacks ?? [])]
      : []),
  ];
  return refs.map((ref) => ref.split("/")[0] ?? "").filter((provider) => provider.length > 0);
}

function mockConfig(
  home: string,
  storePath: string,
  agentOverrides?: Partial<NonNullable<NonNullable<PlayerOneConfig["agents"]>["defaults"]>>,
  telegramOverrides?: Partial<NonNullable<NonNullable<PlayerOneConfig["channels"]>["telegram"]>>,
  agentsList?: Array<{ id: string; default?: boolean }>,
) {
  const cfg = {
    agents: {
      defaults: {
        model: { primary: "anthropic/claude-test-opus-d" },
        models: { "anthropic/claude-test-opus-d": {} },
        workspace: path.join(home, "player-one"),
        ...agentOverrides,
      },
      list: agentsList,
    },
    session: { store: storePath, mainKey: "main" },
    channels: {
      telegram: telegramOverrides ? { ...telegramOverrides } : undefined,
    },
    // The providers these runs route to are connected: the router keeps only connected providers' rows.
  } as PlayerOneConfig;
  setProvidersDbPathForTests(path.join(home, "providers.db"));
  for (const provider of new Set([...CONNECTED_IN_MOCK_CONFIG, ...providersNamedBy(agentOverrides)])) {
    if (!getProvider(provider)) {
      upsertProvider({ id: provider, type: provider, enabled: true, discovery: false }, "operator");
    }
  }
  configSpy.mockReturnValue(cfg);
  return cfg;
}

async function runWithDefaultAgentConfig(params: {
  home: string;
  args: Parameters<typeof agentCommand>[0];
  agentsList?: Array<{ id: string; default?: boolean }>;
}) {
  const store = path.join(params.home, "sessions.json");
  mockConfig(params.home, store, undefined, undefined, params.agentsList);
  await agentCommand(params.args, runtime);
  return vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
}

async function runEmbeddedWithTempConfig(params: {
  args: Parameters<typeof agentCommand>[0];
  agentOverrides?: Partial<NonNullable<NonNullable<PlayerOneConfig["agents"]>["defaults"]>>;
  telegramOverrides?: Partial<NonNullable<NonNullable<PlayerOneConfig["channels"]>["telegram"]>>;
  agentsList?: Array<{ id: string; default?: boolean }>;
}) {
  return withTempHome(async (home) => {
    const store = path.join(home, "sessions.json");
    mockConfig(home, store, params.agentOverrides, params.telegramOverrides, params.agentsList);
    await agentCommand(params.args, runtime);
    return vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
  });
}

function writeSessionStoreSeed(storePath: string, sessions: Record<string, Record<string, unknown>>) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify(sessions, null, 2));
}

function createDefaultAgentResult(params?: { payloads?: Array<Record<string, unknown>>; durationMs?: number }) {
  return {
    payloads: params?.payloads ?? [{ text: "ok" }],
    meta: {
      durationMs: params?.durationMs ?? 5,
      agentMeta: { sessionId: "s", provider: "p", model: "m" },
    },
  };
}

function getLastEmbeddedCall() {
  return vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
}

function expectLastRunProviderModel(provider: string, model: string): void {
  const callArgs = getLastEmbeddedCall();
  expect(callArgs?.provider).toBe(provider);
  expect(callArgs?.model).toBe(model);
}

function readSessionStore<T>(storePath: string): Record<string, T> {
  return loadSessionStore(storePath, "test") as unknown as Record<string, T>;
}

async function withCrossAgentResumeFixture(
  run: (params: { sessionId: string; sessionKey: string; cfg: PlayerOneConfig }) => Promise<void>,
): Promise<void> {
  await withTempHome(async (home) => {
    const storePattern = path.join(home, "sessions", "{agentId}", "sessions.json");
    const execStore = path.join(home, "sessions", "exec", "sessions.json");
    const sessionId = "session-exec-hook";
    const sessionKey = "agent:exec:hook:gmail:thread-1";
    writeSessionStoreSeed(execStore, {
      [sessionKey]: {
        sessionId,
        updatedAt: Date.now(),
        systemSent: true,
      },
    });
    const cfg = mockConfig(home, storePattern, undefined, undefined, [{ id: "dev" }, { id: "exec", default: true }]);
    await run({ sessionId, sessionKey, cfg });
  });
}

async function expectPersistedSessionFile(params: {
  seedKey: string;
  sessionId: string;
  expectedPathFragment: string;
}) {
  await withTempHome(async (home) => {
    const store = path.join(home, "sessions.json");
    writeSessionStoreSeed(store, {
      [params.seedKey]: {
        sessionId: params.sessionId,
        updatedAt: Date.now(),
      },
    });
    mockConfig(home, store);
    await agentCommand({ message: "hi", sessionKey: params.seedKey }, runtime);
    const saved = readSessionStore<{
      sessionId?: string;
      sessionFile?: string;
    }>(store);
    const entry = saved[params.seedKey];
    expect(entry?.sessionId).toBe(params.sessionId);
    expect(entry?.sessionFile).toContain(params.expectedPathFragment);
    expect(getLastEmbeddedCall()?.sessionFile).toBe(entry?.sessionFile);
  });
}

async function runAgentWithSessionKey(sessionKey: string): Promise<void> {
  await agentCommand({ message: "hi", sessionKey }, runtime);
}

async function expectDefaultThinkLevel(params: {
  agentOverrides?: Partial<NonNullable<NonNullable<PlayerOneConfig["agents"]>["defaults"]>>;
  catalogEntry: Record<string, unknown>;
  expected: string;
}) {
  const provider = params.catalogEntry.provider;
  const model = params.catalogEntry.id;
  if (typeof provider !== "string" || typeof model !== "string") {
    throw new Error("thinking fixture requires a provider/model catalogue entry");
  }
  seedRoutingDefaultChain([`${provider}/${model}`]);
  await withTempHome(async (home) => {
    const store = path.join(home, "sessions.json");
    mockConfig(home, store, params.agentOverrides);
    vi.mocked(loadModelCatalog).mockResolvedValueOnce([params.catalogEntry as never]);
    await agentCommand({ message: "hi", to: "+1555" }, runtime);
    expect(getLastEmbeddedCall()?.thinkLevel).toBe(params.expected);
  });
}

function createTelegramOutboundPlugin() {
  const sendWithTelegram = async (
    ctx: {
      deps?: { [channelId: string]: unknown };
      to: string;
      text: string;
      accountId?: string | null;
      mediaUrl?: string;
    },
    mediaUrl?: string,
  ) => {
    const sendTelegram = ctx.deps?.["telegram"] as
      | ((to: string, text: string, opts: Record<string, unknown>) => Promise<{ messageId: string; chatId: string }>)
      | undefined;
    if (!sendTelegram) {
      throw new Error("sendTelegram dependency missing");
    }
    const result = await sendTelegram(ctx.to, ctx.text, {
      accountId: ctx.accountId ?? undefined,
      ...(mediaUrl ? { mediaUrl } : {}),
      verbose: false,
    });
    return {
      channel: "telegram",
      messageId: result.messageId,
      chatId: result.chatId,
    };
  };

  return createOutboundTestPlugin({
    id: "telegram",
    outbound: {
      deliveryMode: "direct",
      sendText: async (ctx) => sendWithTelegram(ctx),
      sendMedia: async (ctx) => sendWithTelegram(ctx, ctx.mediaUrl),
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // The model mockConfig names is what the router answers: the legacy
  // agents.defaults.model key is migrated only at gateway boot, and there is no
  // platform default model for an empty store to fall back on. A case that
  // needs another chain seeds its own.
  seedConnectedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
  MODEL_CONTEXT_TOKEN_CACHE.clear();
  clearSessionStoreCacheForTest();
  resetAgentEventsForTest();
  resetAgentRunContextForTest();
  resetPluginRuntimeStateForTest();
  acpManagerTesting.resetAcpSessionManagerForTests();
  configModule.clearRuntimeConfigSnapshot();
  runCliAgentSpy.mockResolvedValue(createDefaultAgentResult() as never);
  vi.mocked(runEmbeddedPiAgent).mockResolvedValue(createDefaultAgentResult());
  vi.mocked(loadModelCatalog).mockResolvedValue([]);
  vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
  readConfigFileSnapshotForWriteSpy.mockResolvedValue({
    snapshot: { valid: false, resolved: {} as PlayerOneConfig },
    writeOptions: {},
  } as Awaited<ReturnType<typeof configModule.readConfigFileSnapshotForWrite>>);
});

afterEach(() => {
  MODEL_CONTEXT_TOKEN_CACHE.clear();
  setProvidersDbPathForTests(null);
  resetModelFallbackFixture();
});

describe("agentCommand", () => {
  it("rejects the reserved Engram lane for an ordinary local agent run", async () => {
    await expect(
      agentCommand(
        {
          message: "Bypass the ordinary lane",
          agentId: "main",
          lane: "engram",
        },
        runtime,
      ),
    ).rejects.toThrow("The Engram execution lane is reserved for coordinator-admitted Engram runs.");
    expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
  });

  it("runs conversation-memory reminder accounting on the homepage chat path", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:memory-reminder";
      const sessionId = "memory-reminder-session";
      writeSessionStoreSeed(store, {
        [sessionKey]: {
          sessionId,
          updatedAt: Date.now(),
          memoryReminderNextAt: Date.now() - 1,
          memoryReminderReplyCount: 6,
        },
      });
      mockConfig(home, store);

      await agentCommand({ message: "continue", sessionKey }, runtime);

      const call = getLastEmbeddedCall();
      expect(call?.sessionFile).toBeTruthy();
      expect(fs.readFileSync(call?.sessionFile ?? "", "utf8")).toContain('"source":"memory-reminder"');
      expect(vi.mocked(updateSessionStoreAfterAgentRun)).toHaveBeenCalledWith(
        expect.objectContaining({ incrementMemoryReminderReply: true }),
      );
    });
  });

  it("writes the session's queued system events before a web chat turn, once", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:queued-events";
      writeSessionStoreSeed(store, { [sessionKey]: { sessionId: "queued-events-session", updatedAt: Date.now() } });
      mockConfig(home, store);
      resetSystemEventsForTest();
      // What `/fast on` and a model switch leave for the next turn.
      enqueueSystemEvent("Fast mode turned on.", { sessionKey, contextKey: "mode:fast" });
      enqueueSystemEvent("Model switched to anthropic/claude-test-opus-d.", { sessionKey, contextKey: "model:x" });

      await agentCommand({ message: "carry on", sessionKey }, runtime);

      const entries = getLastEmbeddedCall()?.inboundSystemEntries;
      expect(entries).toHaveLength(1);
      expect(entries?.[0]).toMatchObject({ type: "system-events", idempotencyKey: "system-events" });
      expect(entries?.[0]?.text).toMatch(
        /^System: \[[^\]]+\] Fast mode turned on\.\nSystem: \[[^\]]+\] Model switched/,
      );
      // The web chat draws the setting change as a line; the model switch has its own divider.
      const shown = entries?.[0]?.data as { events?: Array<{ text: string }> } | undefined;
      expect(shown?.events?.map((event) => event.text)).toEqual(["Fast mode turned on."]);
      expect(peekSystemEvents(sessionKey)).toEqual([]);

      // Drained once: the next turn carries none.
      await agentCommand({ message: "and again", sessionKey }, runtime);
      expect(getLastEmbeddedCall()?.inboundSystemEntries).toBeUndefined();
    });
  });

  it("isolates inside and outside queued system events by turn origin in agentCommand", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:queued-origin-isolation";
      writeSessionStoreSeed(store, { [sessionKey]: { sessionId: "queued-origin-session", updatedAt: Date.now() } });
      mockConfig(home, store);
      resetSystemEventsForTest();

      enqueueSystemEvent("Operator setting notice", { sessionKey, origin: "operator" });
      enqueueSystemEvent("Software wake payload", { sessionKey, origin: "api" });

      await agentCommand(
        {
          message: "operator turn",
          sessionKey,
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
        },
        runtime,
      );

      const opEntry = getLastEmbeddedCall()?.inboundSystemEntries?.find((entry) => entry.type === "system-events");
      expect(opEntry?.text).toContain("System: ");
      expect(opEntry?.text).toContain("Operator setting notice");
      expect(opEntry?.text).not.toContain("Software wake payload");
      expect(peekSystemEventEntries(sessionKey, { originClass: "outside" })).toHaveLength(1);

      enqueueSystemEvent("Operator follow-up notice", { sessionKey, origin: "operator" });
      await agentCommand(
        {
          message: "software turn",
          sessionKey,
          inputProvenance: { kind: "external_user", sourceChannel: "platform-caller", origin: "api" },
        },
        runtime,
      );

      const swEntry = getLastEmbeddedCall()?.inboundSystemEntries?.find((entry) => entry.type === "system-events");
      expect(swEntry?.text).toContain("System (untrusted): ");
      expect(swEntry?.text).toContain("Software wake payload");
      expect(swEntry?.text).not.toContain("Operator follow-up notice");
      expect(peekSystemEventEntries(sessionKey, { originClass: "inside" })).toHaveLength(1);
    });
  });

  it("sets runtime snapshots from source config before embedded agent run", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const loadedConfig = {
        agents: {
          defaults: {
            model: { primary: "anthropic/claude-test-opus-d" },
            models: { "anthropic/claude-test-opus-d": {} },
            workspace: path.join(home, "player-one"),
          },
        },
        session: { store, mainKey: "main" },
        // A key on a config row is retired on load, so the account is what connects OpenAI.
        auth: { profiles: { "openai:default": { provider: "openai", mode: "api_key" } } },
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              apiKey: {
                source: "env",
                provider: "default",
                id: "OPENAI_API_KEY",
              }, // pragma: allowlist secret
              models: [],
            },
          },
        },
      } as unknown as PlayerOneConfig;
      // OpenAI is the connected provider here (an account, no models): the
      // chain names a model on it, since a chain on an unconnected provider is
      // dropped and there is no platform default model.
      seedConnectedRoutingDefaultChain(["openai/test-model"]);
      const sourceConfig = {
        ...loadedConfig,
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              apiKey: {
                source: "env",
                provider: "default",
                id: "OPENAI_API_KEY",
              }, // pragma: allowlist secret
              models: [],
            },
          },
        },
      } as unknown as PlayerOneConfig;
      const resolvedConfig = {
        ...loadedConfig,
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              apiKey: "sk-resolved-runtime", // pragma: allowlist secret
              models: [],
            },
          },
        },
      } as unknown as PlayerOneConfig;

      configSpy.mockReturnValue(loadedConfig);
      readConfigFileSnapshotForWriteSpy.mockResolvedValue({
        snapshot: { valid: true, resolved: sourceConfig },
        writeOptions: {},
      } as Awaited<ReturnType<typeof configModule.readConfigFileSnapshotForWrite>>);
      const resolveSecretsSpy = vi
        .spyOn(commandSecretGatewayModule, "resolveCommandSecretRefsViaGateway")
        .mockResolvedValueOnce({
          resolvedConfig,
          diagnostics: [],
          targetStatesByPath: {},
          hadUnresolvedTargets: false,
        });

      await agentCommand({ message: "hello", to: "+1555" }, runtime);

      expect(resolveSecretsSpy).toHaveBeenCalledWith({
        config: loadedConfig,
        commandName: "agent",
        targetIds: expect.any(Set),
      });
      expect(setRuntimeConfigSnapshotSpy).toHaveBeenCalledWith(resolvedConfig, sourceConfig);
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0]?.config).toBe(resolvedConfig);
    });
  });

  it("creates a session entry when deriving from --to", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);

      await agentCommand({ message: "hello", to: "+1555" }, runtime);

      const saved = loadSessionStore(store, "test") as unknown as Record<string, { sessionId: string }>;
      const entry = Object.values(saved)[0];
      expect(entry.sessionId).toBeTruthy();
    });
  });

  it("keeps the selected model and persists a typed refusal for directive-only /model", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:main:model-refusal-directive-only";
      const sessionId = "session-model-refusal-directive-only";
      const sessionFile = path.join(home, `${sessionId}.jsonl`);
      await ensureSessionTranscriptHeader({ sessionFile, sessionId });
      writeSessionStoreSeed(store, {
        [sessionKey]: {
          sessionId,
          sessionFile,
          updatedAt: Date.now(),
          inputTokens: 180_000,
          // Admission refuses only against a measurement taken inside the
          // candidate's own tokenizer family (src/sessions/model-fit-check.ts
          // assertSessionFitsCandidateModel); a snapshot without provenance is
          // admitted by design, so record where the 180k was measured.
          usageModelProvider: "openai",
          usageModel: "gpt-small",
          providerOverride: "anthropic",
          modelOverride: "claude-test-opus-d",
        },
      });
      mockConfig(home, store);
      MODEL_CONTEXT_TOKEN_CACHE.set("gpt-small", 128_000);

      await agentCommand(
        {
          message: "/model openai/gpt-small",
          sessionKey,
          runId: "directive-only-refusal",
        },
        runtime,
      );

      const saved = readSessionStore<{
        providerOverride?: string;
        modelOverride?: string;
        sessionFile?: string;
      }>(store)[sessionKey];
      expect(saved).toMatchObject({
        providerOverride: "anthropic",
        modelOverride: "claude-test-opus-d",
      });
      expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
      expect(readSessionMessages(sessionId, store, saved?.sessionFile)).toContainEqual(
        expect.objectContaining({
          role: "user",
          idempotencyKey: "directive-only-refusal:model-refused:openai/gpt-small",
          playerOneSystem: expect.objectContaining({
            type: "model-refused",
            data: {
              candidate: "openai/gpt-small",
              candidateContextWindow: 128_000,
              required: 180_000,
              // The explainer on a refused switch: the refusal plus what stays.
              why: "Can't switch to `openai/gpt-small`: this thread is ~180k tokens; that model's window is 128k. Pick a model with a larger context window or compact the conversation first. The chat stays on its current model.",
            },
          }),
        }),
      );
    });
  });

  // #589: the /model fit check read the bare-id cache, so another provider's
  // window for the same id, written after this one, let a thread through that
  // does not fit the model it was switching to. Both orders of the writes.
  for (const order of ["openai first", "the other provider first"] as const) {
    it(`reads the candidate's window for its own provider when another serves the same id (${order})`, async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:model-refusal-same-id";
        const sessionId = "session-model-refusal-same-id";
        const sessionFile = path.join(home, `${sessionId}.jsonl`);
        await ensureSessionTranscriptHeader({ sessionFile, sessionId });
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId,
            sessionFile,
            updatedAt: Date.now(),
            inputTokens: 180_000,
            usageModelProvider: "openai",
            usageModel: "gpt-small",
            providerOverride: "anthropic",
            modelOverride: "claude-test-opus-d",
          },
        });
        mockConfig(home, store);
        const writes = [
          () => MODEL_CONTEXT_TOKEN_CACHE.set("openai/gpt-small", 128_000),
          () => MODEL_CONTEXT_TOKEN_CACHE.set("other-provider/gpt-small", 1_000_000),
        ];
        for (const write of order === "openai first" ? writes : writes.toReversed()) {
          write();
        }

        await agentCommand({ message: "/model openai/gpt-small", sessionKey, runId: "same-id-refusal" }, runtime);

        const saved = readSessionStore<{ sessionFile?: string }>(store)[sessionKey];
        expect(readSessionMessages(sessionId, store, saved?.sessionFile)).toContainEqual(
          expect.objectContaining({
            playerOneSystem: expect.objectContaining({
              type: "model-refused",
              data: expect.objectContaining({ candidate: "openai/gpt-small", candidateContextWindow: 128_000 }),
            }),
          }),
        );
      });
    });
  }

  it("records a mixed inline /model refusal before dispatching on the selected model", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:main:model-refusal-inline";
      const sessionId = "session-model-refusal-inline";
      const sessionFile = path.join(home, `${sessionId}.jsonl`);
      await ensureSessionTranscriptHeader({ sessionFile, sessionId });
      writeSessionStoreSeed(store, {
        [sessionKey]: {
          sessionId,
          sessionFile,
          updatedAt: Date.now(),
          inputTokens: 180_000,
          // Admission refuses only against a measurement taken inside the
          // candidate's own tokenizer family (src/sessions/model-fit-check.ts
          // assertSessionFitsCandidateModel); a snapshot without provenance is
          // admitted by design, so record where the 180k was measured.
          usageModelProvider: "openai",
          usageModel: "gpt-small",
          providerOverride: "anthropic",
          modelOverride: "claude-test-opus-d",
        },
      });
      mockConfig(home, store);
      seedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
      MODEL_CONTEXT_TOKEN_CACHE.set("gpt-small", 128_000);
      let dispatchSawRefusal = false;
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (params) => {
        dispatchSawRefusal = fs.readFileSync(params.sessionFile, "utf8").includes('"type":"model-refused"');
        return createDefaultAgentResult();
      });

      await agentCommand(
        {
          message: "/model openai/gpt-small Continue here",
          sessionKey,
          runId: "inline-refusal",
        },
        runtime,
      );

      expect(dispatchSawRefusal).toBe(true);
      expectLastRunProviderModel("anthropic", "claude-test-opus-d");
      expect(getLastEmbeddedCall()?.prompt).toContain("Continue here");
      const saved = readSessionStore<{
        providerOverride?: string;
        modelOverride?: string;
      }>(store)[sessionKey];
      expect(saved).toMatchObject({
        providerOverride: "anthropic",
        modelOverride: "claude-test-opus-d",
      });
    });
  });

  it("persists thinking and verbose overrides", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);

      await agentCommand({ message: "hi", to: "+1222", thinking: "high", verbose: "on" }, runtime);

      const saved = loadSessionStore(store, "test") as unknown as Record<
        string,
        { thinkingLevel?: string; verboseLevel?: string }
      >;
      const entry = Object.values(saved)[0];
      expect(entry.thinkingLevel).toBe("high");
      expect(entry.verboseLevel).toBe("on");

      const callArgs = vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
      expect(callArgs?.thinkLevel).toBe("high");
      expect(callArgs?.verboseLevel).toBe("on");
    });
  });

  describe("a remote peer's `/model` (#773)", () => {
    // The `agent` method runs every `remote_peer` turn with inline directives
    // off (`inputProvenanceAllowsCommands`). What that buys, on the real store:
    // the chat keeps its model and the model reads the peer's words as sent.
    // The pair shows the flag is what decides, not something incidental.
    async function peerSendsModelDirective(parseInlineDirectives: false | undefined) {
      return await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:a2a:0123456789abcdef";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-peer-directive",
            updatedAt: Date.now(),
            providerOverride: "anthropic",
            modelOverride: "claude-test-opus-d",
          },
        });
        mockConfig(home, store, {
          models: { "anthropic/claude-test-opus-d": {}, "openai/gpt-small": {} },
        });
        seedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
        // Both models are real here, so a switch that happened sticks.
        vi.mocked(loadModelCatalog).mockResolvedValue([
          { id: "claude-test-opus-d", name: "Claude Test Opus D", provider: "anthropic" },
          { id: "gpt-small", name: "GPT Small", provider: "openai" },
        ]);

        await agentCommandFromIngress(
          {
            message: "/model openai/gpt-small hello",
            sessionKey,
            senderIsOwner: false,
            allowModelOverride: false,
            inputProvenance: {
              kind: "remote_peer",
              sourceChannel: "a2a",
              remoteAuthor: { kind: "agent", displayName: "Rae", peerId: "peer-acme" },
            },
            ...(parseInlineDirectives === false ? { parseInlineDirectives } : {}),
          },
          runtime,
        );

        return {
          saved: readSessionStore<{ providerOverride?: string; modelOverride?: string }>(store)[sessionKey],
          prompt: getLastEmbeddedCall()?.prompt,
        };
      });
    }

    it("keeps the chat's model and hands the model the words as sent", async () => {
      const { saved, prompt } = await peerSendsModelDirective(false);

      expect(saved).toMatchObject({ providerOverride: "anthropic", modelOverride: "claude-test-opus-d" });
      expect(prompt).toBe("/model openai/gpt-small hello");
    });

    it("keeps the chat's model and hands the model the words as sent even when parseInlineDirectives is omitted", async () => {
      const { saved, prompt } = await peerSendsModelDirective(undefined);

      expect(saved).toMatchObject({ providerOverride: "anthropic", modelOverride: "claude-test-opus-d" });
      expect(prompt).toBe("/model openai/gpt-small hello");
    });
  });

  describe("inter-session and internal-system inline directives (T-1205)", () => {
    const SMOKING_GUN_PROSE =
      "To use it for this chat, pick it with /model openai/gpt-6.2-sol@openai:default. To let Arc use it automatically, switch Chat on under Admin → Accounts.";

    async function runDirectiveCase(params: {
      message: string;
      inputProvenance?: NonNullable<Parameters<typeof agentCommandFromIngress>[0]["inputProvenance"]>;
      inputSystemEntry?: Parameters<typeof agentCommandFromIngress>[0]["inputSystemEntry"];
      teamChat?: Parameters<typeof agentCommandFromIngress>[0]["teamChat"];
      parseInlineDirectives?: boolean;
      senderIsOwner?: boolean;
    }) {
      return await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:main";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-t1205-directive",
            updatedAt: Date.now(),
            providerOverride: "anthropic",
            modelOverride: "claude-test-opus-d",
          },
        });
        mockConfig(home, store, {
          models: {
            "anthropic/claude-test-opus-d": {},
            "openai/gpt-6.2-sol": {},
            "openai/gpt-small": {},
          },
        });
        seedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
        vi.mocked(loadModelCatalog).mockResolvedValue([
          { id: "claude-test-opus-d", name: "Claude Test Opus D", provider: "anthropic" },
          { id: "gpt-6.2-sol", name: "GPT 6.2 Sol", provider: "openai" },
          { id: "gpt-small", name: "GPT Small", provider: "openai" },
        ]);

        await agentCommandFromIngress(
          {
            message: params.message,
            sessionKey,
            senderIsOwner: params.senderIsOwner ?? true,
            allowModelOverride: false,
            ...(params.inputProvenance ? { inputProvenance: params.inputProvenance } : {}),
            ...(params.inputSystemEntry ? { inputSystemEntry: params.inputSystemEntry } : {}),
            ...(params.teamChat ? { teamChat: params.teamChat } : {}),
            ...(params.parseInlineDirectives !== undefined
              ? { parseInlineDirectives: params.parseInlineDirectives }
              : {}),
          },
          runtime,
        );

        const saved = readSessionStore<{
          providerOverride?: string;
          modelOverride?: string;
          authProfileOverride?: string;
          authProfileOverrideSource?: string;
          modelInitiatedBy?: string;
        }>(store)[sessionKey];
        const call = getLastEmbeddedCall();
        return { saved, prompt: call?.prompt, provider: call?.provider, model: call?.model };
      });
    }

    it("sets the model and the account an operator names in an ordinary chat", async () => {
      const { saved } = await runDirectiveCase({ message: "/model openai/gpt-6.2-sol@openai:default" });

      expect(saved).toMatchObject({
        providerOverride: "openai",
        modelOverride: "gpt-6.2-sol",
        authProfileOverride: "openai:default",
        authProfileOverrideSource: "user",
      });
    });

    it.each([
      ["mid-sentence relayed error prose", SMOKING_GUN_PROSE],
      ["standalone line-start /model", "/model openai/gpt-6.2-sol@openai:default"],
      ["line-start /model with trailing text", "/model openai/gpt-6.2-sol@openai:default please check this"],
    ])("does not parse, strip, or apply %s on an inter_session teammate turn", async (_label, message) => {
      const { saved, prompt, provider, model } = await runDirectiveCase({
        message,
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:harness:subagent:launcher",
          sourceTool: "teammate",
          origin: "operator",
        },
      });

      expect(saved?.providerOverride).toBe("anthropic");
      expect(saved?.modelOverride).toBe("claude-test-opus-d");
      expect(saved?.authProfileOverride).toBeUndefined();
      expect(saved?.authProfileOverrideSource).toBeUndefined();
      expect(provider).toBe("anthropic");
      expect(model).toBe("claude-test-opus-d");
      expect(prompt).toBe(message);
    });

    it("does not parse, strip, or apply /model on an internal_system turn or system entry without provenance", async () => {
      const fromProvenance = await runDirectiveCase({
        message: SMOKING_GUN_PROSE,
        inputProvenance: { kind: "internal_system", sourceTool: "timer", origin: "operator" },
      });
      expect(fromProvenance.saved?.providerOverride).toBe("anthropic");
      expect(fromProvenance.saved?.modelOverride).toBe("claude-test-opus-d");
      expect(fromProvenance.saved?.authProfileOverride).toBeUndefined();
      expect(fromProvenance.prompt).toBe(SMOKING_GUN_PROSE);

      const fromSystemEntry = await runDirectiveCase({
        message: SMOKING_GUN_PROSE,
        inputSystemEntry: {
          type: "timer-callback",
          text: SMOKING_GUN_PROSE,
          idempotencyKey: "timer-t1205-1",
        },
      });
      expect(fromSystemEntry.saved?.providerOverride).toBe("anthropic");
      expect(fromSystemEntry.saved?.modelOverride).toBe("claude-test-opus-d");
      expect(fromSystemEntry.saved?.authProfileOverride).toBeUndefined();
      expect(fromSystemEntry.prompt).toBe(SMOKING_GUN_PROSE);
    });

    it.each([
      ["mid-sentence relayed error prose", SMOKING_GUN_PROSE],
      ["line-start /model with trailing text", "/model openai/gpt-6.2-sol@openai:default summarize this shared note"],
    ])(
      "does not parse, strip, or apply %s on a paired-node agent.request share (T-1205 P1)",
      async (_label, message) => {
        const { saved, prompt, provider, model } = await runDirectiveCase({
          message,
          senderIsOwner: false,
          parseInlineDirectives: false,
          inputProvenance: {
            kind: "internal_system",
            sourceChannel: "node",
            sourceTool: "gateway.node.agent.request",
            origin: "api",
          },
        });

        expect(saved?.providerOverride).toBe("anthropic");
        expect(saved?.modelOverride).toBe("claude-test-opus-d");
        expect(saved?.authProfileOverride).toBeUndefined();
        expect(saved?.authProfileOverrideSource).toBeUndefined();
        expect(provider).toBe("anthropic");
        expect(model).toBe("claude-test-opus-d");
        expect(prompt).toBe(message);
      },
    );

    it("still parses, strips, and applies /model on an authentic external_user operator turn", async () => {
      const { saved, prompt, provider, model } = await runDirectiveCase({
        message: "/model openai/gpt-small hello from operator",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
      });

      expect(saved?.providerOverride).toBe("openai");
      expect(saved?.modelOverride).toBe("gpt-small");
      expect(provider).toBe("openai");
      expect(model).toBe("gpt-small");
      expect(prompt).toBe("hello from operator");
    });
  });

  it("keeps the compact time out of the base and visible user prompts", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 6, 6, 13, 30, 59));
    try {
      const callArgs = await runEmbeddedWithTempConfig({
        args: { message: "hi", to: "+1555" },
      });

      expect(callArgs?.prompt).toBe("hi");
      expect(callArgs?.extraSystemPrompt).toBeUndefined();
      expect(callArgs?.inboundSystemContext).toBe("[system] time: 1:30:59pm 6/Jul/2026 UTC [/system]");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it.each([
    {
      name: "defaults senderIsOwner to true for local agent runs",
      args: { message: "hi", to: "+1555" },
      expected: true,
    },
    {
      name: "honors explicit senderIsOwner override",
      args: { message: "hi", to: "+1555", senderIsOwner: false },
      expected: false,
    },
  ])("$name", async ({ args, expected }) => {
    const callArgs = await runEmbeddedWithTempConfig({ args });
    expect(callArgs?.senderIsOwner).toBe(expected);
  });

  it("hands the run what the operator typed, when the door recorded it", async () => {
    const typed = await runEmbeddedWithTempConfig({
      args: { message: "hi", to: "+1555", operatorTypedText: "hi" },
    });
    expect(typed?.operatorTypedText).toBe("hi");
    const other = await runEmbeddedWithTempConfig({ args: { message: "hi", to: "+1555" } });
    expect(other?.operatorTypedText).toBeUndefined();
  });

  it("requires explicit senderIsOwner for ingress runs", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);
      await expect(
        // Runtime guard for non-TS callers; TS callsites are statically typed.
        agentCommandFromIngress({ message: "hi", to: "+1555" } as never, runtime),
      ).rejects.toThrow("senderIsOwner must be explicitly set for ingress agent runs.");
    });
  });

  it("requires explicit allowModelOverride for ingress runs", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);
      await expect(
        // Runtime guard for non-TS callers; TS callsites are statically typed.
        agentCommandFromIngress(
          {
            message: "hi",
            to: "+1555",
            senderIsOwner: false,
          } as never,
          runtime,
        ),
      ).rejects.toThrow("allowModelOverride must be explicitly set for ingress agent runs.");
    });
  });

  it("honors explicit senderIsOwner for ingress runs", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);
      await agentCommandFromIngress(
        {
          message: "hi",
          to: "+1555",
          senderIsOwner: false,
          allowModelOverride: false,
        },
        runtime,
      );
      const ingressCall = vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
      expect(ingressCall?.senderIsOwner).toBe(false);
      expect(ingressCall).not.toHaveProperty("allowModelOverride");
    });
  });

  it("resolves a spawned run's elevation from its parent session's owner, again and not by a copied decision", async () => {
    // A subagent has no sender of its own, so it re-resolves its PARENT
    // session's owner off the persisted lineage -- never a caller-supplied
    // parent, never a copied 30-minute record -- and runs the one shared
    // resolver against it. So removing an allow-list entry takes effect on the
    // next spawn with no cache to wait out.
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const cfg = mockConfig(home, store);
      cfg.tools = {
        elevated: { enabled: true, allowFrom: { telegram: ["12345"] } },
      } as PlayerOneConfig["tools"];

      // The parent is a Telegram DM whose peer is on the allow-list. No
      // elevatedDefault, so the owner resolves at `on` -- availability, which
      // the exec table elevates nothing below `full` from without the call
      // asking. On tenant-1a2b3c4e at 10:28Z on 2026-09-07 the old reading of `on`
      // sent every worker command to interactive approval; the requests timed
      // out, the commands were dropped unrun and the build stalled.
      await agentCommandFromIngress(
        {
          message: "do the thing",
          sessionKey: "agent:main:subagent:worker-1",
          spawnedBy: "agent:main:telegram:acct-1:direct:12345",
          senderIsOwner: true,
          allowModelOverride: false,
        },
        runtime,
      );
      expect(getLastEmbeddedCall()?.bashElevated).toEqual({
        enabled: true,
        allowed: true,
        defaultLevel: "on",
      });
      // A spawned run is never attended: there is nobody in front of it to
      // answer a card.
      expect(getLastEmbeddedCall()?.attended).toBeUndefined();

      // A parent session key that names no person and no channel -- another
      // subagent -- has no owner to resolve, so the child resolves none.
      await agentCommandFromIngress(
        {
          message: "do the thing",
          sessionKey: "agent:main:subagent:worker-2",
          spawnedBy: "agent:main:subagent:parent-worker",
          senderIsOwner: true,
          allowModelOverride: false,
        },
        runtime,
      );
      expect(getLastEmbeddedCall()?.bashElevated).toBeUndefined();

      // A parent DM whose peer is NOT on the allow-list resolves an owner but no
      // grant: the run carries the refused decision (a `off` level with the
      // gates recorded), never an elevation.
      await agentCommandFromIngress(
        {
          message: "do the thing",
          sessionKey: "agent:main:subagent:worker-3",
          spawnedBy: "agent:main:telegram:acct-1:direct:99999",
          senderIsOwner: true,
          allowModelOverride: false,
        },
        runtime,
      );
      expect(getLastEmbeddedCall()?.bashElevated).toEqual({
        enabled: true,
        allowed: false,
        defaultLevel: "off",
      });
      expect(getLastEmbeddedCall()?.attended).toBeUndefined();
    });
  });

  it("binds a fresh OpenAI ingress generation before dispatching (issue #356)", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:main:openai:fresh-request";
      mockConfig(home, store);

      await agentCommandFromIngress(
        {
          message: "hi",
          sessionKey,
          senderIsOwner: true,
          allowModelOverride: true,
          parseInlineDirectives: false,
        },
        runtime,
      );

      const run = getLastEmbeddedCall();
      const entry = readSessionStore<{
        sessionId?: string;
        sessionFile?: string;
      }>(store)[sessionKey];
      const runSessionId = run?.sessionId;
      if (!runSessionId) {
        throw new Error("fresh ingress run did not reach the embedded runner");
      }
      expect(entry?.sessionId).toBe(runSessionId);
      expect(entry?.sessionFile).toBe(run?.sessionFile);
      expect(path.basename(entry?.sessionFile ?? "")).toContain(runSessionId);
    });
  });

  it("binds a fresh passthrough catalogue generation before model output", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:passthrough:openai:fresh-request";
      setChatCatalogDbPathForTests(path.join(home, "1p.db"));
      mockConfig(home, store);
      try {
        await agentCommandFromIngress(
          {
            message: "hi",
            sessionKey,
            senderIsOwner: true,
            allowModelOverride: true,
            allowPassthroughSession: true,
            parseInlineDirectives: false,
          },
          runtime,
        );

        const run = getLastEmbeddedCall();
        const entry = readSessionStore<{
          sessionId?: string;
          sessionFile?: string;
        }>(store)[sessionKey];
        const header = JSON.parse(fs.readFileSync(entry?.sessionFile ?? "", "utf8").split("\n", 1)[0] ?? "{}") as {
          id?: string;
        };
        expect(getChat(sessionKey)).toMatchObject({
          sessionId: run?.sessionId,
          agentId: "passthrough",
        });
        expect(
          getChatCatalogDb()
            .prepare("SELECT lastExternalUserAt FROM session_index WHERE sessionKey = ?")
            .get(sessionKey),
        ).toEqual({ lastExternalUserAt: null });
        expect(entry?.sessionId).toBe(run?.sessionId);
        expect(header.id).toBe(run?.sessionId);
      } finally {
        closeChatCatalogDbForTests();
        setChatCatalogDbPathForTests(null);
      }
    });
  });

  it("transitions a stale passthrough generation before dispatch", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:passthrough:openai:stale-rollover";
      const previousSessionId = "stale-generation";
      const previousSessionFile = path.join(home, "sessions", `${previousSessionId}.jsonl`);
      fs.mkdirSync(path.dirname(previousSessionFile), { recursive: true });
      fs.writeFileSync(previousSessionFile, `${JSON.stringify({ type: "session", id: previousSessionId })}\n`);
      writeSessionStoreSeed(store, {
        [sessionKey]: {
          sessionId: previousSessionId,
          sessionFile: previousSessionFile,
          updatedAt: 1,
        },
      });
      setChatCatalogDbPathForTests(path.join(home, "1p.db"));
      const cfg = mockConfig(home, store);
      cfg.session = { ...cfg.session, reset: { mode: "idle", idleMinutes: 1 } };
      try {
        expect(
          ensureBoundChatSessionIdentity({
            sessionKey,
            sessionId: previousSessionId,
            agentId: "passthrough",
          }),
        ).toBe("inserted_bound");

        await agentCommandFromIngress(
          {
            message: "hi",
            sessionKey,
            senderIsOwner: true,
            allowModelOverride: true,
            allowPassthroughSession: true,
            parseInlineDirectives: false,
          },
          runtime,
        );

        const run = getLastEmbeddedCall();
        const entry = readSessionStore<SessionEntry>(store)[sessionKey];
        expect(run?.sessionId).not.toBe(previousSessionId);
        expect(entry?.sessionId).toBe(run?.sessionId);
        expect(getChat(sessionKey)?.sessionId).toBe(run?.sessionId);
      } finally {
        closeChatCatalogDbForTests();
        setChatCatalogDbPathForTests(null);
      }
    });
  });

  it("restores a stale passthrough runtime generation when catalogue transition conflicts", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:passthrough:openai:stale-rollover-conflict";
      const previousSessionId = "stale-runtime-generation";
      const competingSessionId = "competing-catalogue-generation";
      writeSessionStoreSeed(store, {
        [sessionKey]: {
          sessionId: previousSessionId,
          updatedAt: 1,
          label: "preserve me",
        },
      });
      setChatCatalogDbPathForTests(path.join(home, "1p.db"));
      const cfg = mockConfig(home, store);
      cfg.session = { ...cfg.session, reset: { mode: "idle", idleMinutes: 1 } };
      try {
        expect(
          ensureBoundChatSessionIdentity({
            sessionKey,
            sessionId: competingSessionId,
            agentId: "passthrough",
          }),
        ).toBe("inserted_bound");

        await expect(
          agentCommandFromIngress(
            {
              message: "hi",
              sessionKey,
              senderIsOwner: true,
              allowModelOverride: true,
              allowPassthroughSession: true,
              parseInlineDirectives: false,
            },
            runtime,
          ),
        ).rejects.toThrow("chat catalogue generation conflicts");

        expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
        expect(readSessionStore<SessionEntry>(store)[sessionKey]).toMatchObject({
          sessionId: previousSessionId,
          updatedAt: 1,
          label: "preserve me",
        });
        expect(getChat(sessionKey)?.sessionId).toBe(competingSessionId);
      } finally {
        closeChatCatalogDbForTests();
        setChatCatalogDbPathForTests(null);
      }
    });
  });

  it("binds a literal passthrough directive without dispatching a model", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:passthrough:openai:literal-directive";
      setChatCatalogDbPathForTests(path.join(home, "1p.db"));
      mockConfig(home, store);
      try {
        await agentCommandFromIngress(
          {
            message: "/model anthropic/claude-test-opus-d",
            sessionKey,
            senderIsOwner: true,
            allowModelOverride: true,
            allowPassthroughSession: true,
          },
          runtime,
        );

        const entry = readSessionStore<SessionEntry>(store)[sessionKey];
        expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
        expect(entry?.sessionId).toBeTruthy();
        expect(getChat(sessionKey)?.sessionId).toBe(entry?.sessionId);
      } finally {
        closeChatCatalogDbForTests();
        setChatCatalogDbPathForTests(null);
      }
    });
  });

  it("keeps passthrough identity bound when model catalogue loading fails", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:passthrough:openai:catalogue-load-failure";
      setChatCatalogDbPathForTests(path.join(home, "1p.db"));
      mockConfig(home, store);
      vi.mocked(loadModelCatalog).mockRejectedValueOnce(new Error("catalogue unavailable"));
      try {
        await expect(
          agentCommandFromIngress(
            {
              message: "hi",
              sessionKey,
              senderIsOwner: true,
              allowModelOverride: true,
              allowPassthroughSession: true,
              parseInlineDirectives: false,
            },
            runtime,
          ),
        ).rejects.toThrow("catalogue unavailable");

        const entry = readSessionStore<SessionEntry>(store)[sessionKey];
        expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
        expect(entry?.sessionId).toBeTruthy();
        expect(getChat(sessionKey)?.sessionId).toBe(entry?.sessionId);
      } finally {
        closeChatCatalogDbForTests();
        setChatCatalogDbPathForTests(null);
      }
    });
  });

  it("keeps the passthrough catalogue generation bound when every model attempt fails", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:passthrough:openai:failed-request";
      setChatCatalogDbPathForTests(path.join(home, "1p.db"));
      mockConfig(home, store);
      vi.mocked(runEmbeddedPiAgent).mockImplementation(async (params) => {
        expect(getChat(sessionKey)?.sessionId).toBe(params.sessionId);
        throw new FailoverError("provider is cooling down", {
          reason: "rate_limit",
          provider: "anthropic",
          status: 429,
        });
      });
      try {
        await expect(
          agentCommandFromIngress(
            {
              message: "hi",
              sessionKey,
              senderIsOwner: true,
              allowModelOverride: true,
              allowPassthroughSession: true,
              parseInlineDirectives: false,
            },
            runtime,
          ),
        ).rejects.toThrow();

        const entry = readSessionStore<{ sessionId?: string }>(store)[sessionKey];
        expect(entry?.sessionId).toBeTruthy();
        expect(getChat(sessionKey)?.sessionId).toBe(entry?.sessionId);
      } finally {
        closeChatCatalogDbForTests();
        setChatCatalogDbPathForTests(null);
      }
    });
  });

  it("does not create a blank passthrough catalogue row when generation proof fails", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:passthrough:openai:bad-header";
      const sessionId = "expected-generation";
      const sessionFile = path.join(home, "sessions", `${sessionId}.jsonl`);
      fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
      fs.writeFileSync(
        sessionFile,
        `${JSON.stringify({
          type: "session",
          id: "different-generation",
          timestamp: "2026-08-13T00:00:00.000Z",
        })}\n`,
      );
      writeSessionStoreSeed(store, {
        [sessionKey]: { sessionId, sessionFile, updatedAt: Date.now() },
      });
      setChatCatalogDbPathForTests(path.join(home, "1p.db"));
      mockConfig(home, store);
      try {
        const sessionEntry = readSessionStore<SessionEntry>(store)[sessionKey];
        await expect(
          ensurePassthroughSessionGenerationIdentity({
            sessionKey,
            sessionId,
            agentId: "passthrough",
            storePath: store,
            sessionFile,
            sessionEntry,
          }),
        ).rejects.toThrow("chat session transcript generation changed");
        expect(getChat(sessionKey)).toBeNull();
      } finally {
        closeChatCatalogDbForTests();
        setChatCatalogDbPathForTests(null);
      }
    });
  });

  it("preserves a competing passthrough catalogue generation before dispatch", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:passthrough:openai:catalogue-conflict";
      const competingSessionId = "competing-catalogue-generation";
      setChatCatalogDbPathForTests(path.join(home, "1p.db"));
      mockConfig(home, store);
      try {
        expect(
          ensureBoundChatSessionIdentity({
            sessionKey,
            sessionId: competingSessionId,
            agentId: "passthrough",
          }),
        ).toBe("inserted_bound");

        await expect(
          agentCommandFromIngress(
            {
              message: "hi",
              sessionKey,
              senderIsOwner: true,
              allowModelOverride: true,
              allowPassthroughSession: true,
              parseInlineDirectives: false,
            },
            runtime,
          ),
        ).rejects.toThrow("chat catalogue generation conflicts");

        expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
        expect(getChat(sessionKey)?.sessionId).toBe(competingSessionId);
        expect(readSessionStore(store)[sessionKey]).toBeUndefined();
      } finally {
        closeChatCatalogDbForTests();
        setChatCatalogDbPathForTests(null);
      }
    });
  });

  it("refuses a passthrough reset during reminder persistence before dispatch", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:passthrough:openai:reminder-reset";
      const competingSessionId = "reminder-reset-generation";
      setChatCatalogDbPathForTests(path.join(home, "1p.db"));
      mockConfig(home, store);
      vi.mocked(memoryReminderModule.runMemoryReminderIfNeeded).mockImplementationOnce(async (params) => {
        const previousSessionId = params.sessionEntry?.sessionId;
        const competing = await mutateSessionStoreEntry({
          storePath: store,
          sessionKey,
          mutate: (existing) => ({
            ...existing,
            sessionId: competingSessionId,
            sessionFile: undefined,
            updatedAt: Date.now(),
          }),
        });
        expect(
          transitionChatSessionIdentity({
            sessionKey,
            expectedSessionId: previousSessionId ?? null,
            nextSessionId: competingSessionId,
            agentId: "passthrough",
          }),
        ).toBe("transitioned");
        return competing ?? params.sessionEntry;
      });
      try {
        await expect(
          agentCommandFromIngress(
            {
              message: "hi",
              sessionKey,
              senderIsOwner: true,
              allowModelOverride: true,
              allowPassthroughSession: true,
              parseInlineDirectives: false,
            },
            runtime,
          ),
        ).rejects.toThrow(`changed from`);

        expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
        expect(readSessionStore<{ sessionId?: string }>(store)[sessionKey]).toMatchObject({
          sessionId: competingSessionId,
        });
        expect(getChat(sessionKey)?.sessionId).toBe(competingSessionId);
      } finally {
        closeChatCatalogDbForTests();
        setChatCatalogDbPathForTests(null);
      }
    });
  });

  it("does not persist a failed turn after the dispatched generation is reset", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:passthrough:openai:reset-during-attempt";
      const runId = "reset-during-attempt-run";
      const replacementSessionId = "replacement-during-attempt";
      let originalSessionFile = "";
      const staleTerminalEvents: Array<Record<string, unknown>> = [];
      const stopEvents = onAgentEvent((event) => {
        if (event.runId === runId && event.stream === "lifecycle" && event.data?.phase === "error") {
          staleTerminalEvents.push(event.data);
        }
      });
      setChatCatalogDbPathForTests(path.join(home, "1p.db"));
      mockConfig(home, store);
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (params) => {
        expect(getAgentRunContext(params.runId)?.beforeTranscriptWrite).toEqual(expect.any(Function));
        originalSessionFile = params.sessionFile;
        const previousSessionId = params.sessionId;
        await mutateSessionStoreEntry({
          storePath: store,
          sessionKey,
          mutate: (existing) => ({
            ...existing,
            sessionId: replacementSessionId,
            sessionFile: undefined,
            updatedAt: Date.now(),
          }),
        });
        expect(
          transitionChatSessionIdentity({
            sessionKey,
            expectedSessionId: previousSessionId,
            nextSessionId: replacementSessionId,
            agentId: "passthrough",
          }),
        ).toBe("transitioned");
        throw new Error("attempt failed after reset");
      });
      try {
        await expect(
          agentCommandFromIngress(
            {
              message: "must not be written to the old generation",
              sessionKey,
              runId,
              senderIsOwner: true,
              allowModelOverride: true,
              allowPassthroughSession: true,
              parseInlineDirectives: false,
            },
            runtime,
          ),
        ).rejects.toThrow();

        expect(readSessionStore<{ sessionId?: string }>(store)[sessionKey]?.sessionId).toBe(replacementSessionId);
        expect(getChat(sessionKey)?.sessionId).toBe(replacementSessionId);
        expect(fs.readFileSync(originalSessionFile, "utf8").split(/\r?\n/).filter(Boolean)).toHaveLength(1);
        expect(staleTerminalEvents).toEqual([]);
      } finally {
        stopEvents();
        closeChatCatalogDbForTests();
        setChatCatalogDbPathForTests(null);
      }
    });
  });

  it("refuses a competing generation before OpenAI ingress dispatch (issue #356)", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:main:openai:competing-request";
      const competingSessionId = "competing-session-id";
      mockConfig(home, store);
      vi.mocked(workspaceModule.ensureAgentWorkspace).mockImplementationOnce(async (params) => {
        await mutateSessionStoreEntry({
          storePath: store,
          sessionKey,
          mutate: () => ({
            sessionId: competingSessionId,
            updatedAt: Date.now(),
          }),
        });
        return { dir: params?.dir ?? path.join(home, "player-one") };
      });

      await expect(
        agentCommandFromIngress(
          {
            message: "hi",
            sessionKey,
            senderIsOwner: true,
            allowModelOverride: true,
            parseInlineDirectives: false,
          },
          runtime,
        ),
      ).rejects.toThrow("session generation changed before session entry persistence");

      expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
      expect(readSessionStore<{ sessionId?: string; sessionFile?: string }>(store)[sessionKey]).toMatchObject({
        sessionId: competingSessionId,
      });
    });
  });

  it("refuses a reset after the initial OpenAI generation claim (issue #356)", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:main:openai:reset-after-claim";
      const competingSessionId = "reset-session-id";
      writeSessionStoreSeed(store, {
        [sessionKey]: {
          sessionId: "original-session-id",
          updatedAt: Date.now(),
          authProfileOverride: "missing-profile",
          authProfileOverrideSource: "user",
        },
      });
      mockConfig(home, store);
      vi.mocked(loadModelCatalog).mockImplementationOnce(async () => {
        await mutateSessionStoreEntry({
          storePath: store,
          sessionKey,
          mutate: () => ({
            sessionId: competingSessionId,
            updatedAt: Date.now(),
          }),
        });
        return [{ id: "claude-test-opus-d", name: "Opus", provider: "anthropic" }];
      });

      await expect(
        agentCommandFromIngress(
          {
            message: "hi",
            sessionKey,
            senderIsOwner: true,
            allowModelOverride: true,
            parseInlineDirectives: false,
          },
          runtime,
        ),
      ).rejects.toThrow("session generation changed before session entry persistence");

      expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
      expect(readSessionStore<{ sessionId?: string }>(store)[sessionKey]).toMatchObject({
        sessionId: competingSessionId,
      });
    });
  });

  it("threads gateway plugin binding through the live ingress runner", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);
      await agentCommandFromIngress(
        {
          message: "hi",
          to: "+1555",
          senderIsOwner: false,
          allowModelOverride: false,
          allowGatewaySubagentBinding: true,
        },
        runtime,
      );

      expect(getLastEmbeddedCall()?.allowGatewaySubagentBinding).toBe(true);
    });
  });

  it("threads team-chat reply context through the live ingress runner", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store, undefined, undefined, [{ id: "main", default: true }, { id: "researcher" }]);
      const teamChat = {
        record: {
          threadId: "thread-live-ingress",
          fromAgentId: "main",
          fromSessionKey: "agent:main:main",
          toAgentId: "researcher",
          toSessionKey: "agent:researcher:subagent:a2a-thread-live-ingress",
          deliveryMode: "wake",
          direction: "incoming",
          runId: "run-live-ingress",
        },
        captureReply: true,
      } as const;

      await agentCommandFromIngress(
        {
          message: "Reply to this typed team-chat turn",
          sessionKey: teamChat.record.toSessionKey,
          senderIsOwner: false,
          allowModelOverride: false,
          teamChat,
        },
        runtime,
      );

      const call = getLastEmbeddedCall();
      expect(call?.teamChat).toEqual(teamChat);
      expect(call?.prompt).toBe("Reply to this typed team-chat turn");
      expect(call?.prompt).not.toContain("[Team chat:");
      expect(call?.inboundSystemContext).not.toContain("teammate(action=");
      expect(call?.inboundSystemContext).not.toContain("Team chat");
    });
  });

  it("resumes when session-id is provided", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      writeSessionStoreSeed(store, {
        foo: {
          sessionId: "session-123",
          updatedAt: Date.now(),
          systemSent: true,
        },
      });
      mockConfig(home, store);

      await agentCommand({ message: "resume me", sessionId: "session-123" }, runtime);

      const callArgs = vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
      expect(callArgs?.sessionId).toBe("session-123");
    });
  });

  it("uses the resumed session agent scope when sessionId resolves to another agent store", async () => {
    await withCrossAgentResumeFixture(async ({ sessionId, sessionKey, cfg }) => {
      const resolution = resolveSession({ cfg, sessionId });
      expect(resolution.sessionKey).toBe(sessionKey);
      const agentId = resolveSessionAgentId({
        sessionKey: resolution.sessionKey,
        config: cfg,
      });
      expect(agentId).toBe("exec");
      expect(resolveAgentDir(cfg, agentId)).toContain(`${path.sep}agents${path.sep}exec${path.sep}agent`);
    });
  });

  it("forwards resolved outbound session context when resuming by sessionId", async () => {
    await withCrossAgentResumeFixture(async ({ sessionId, sessionKey, cfg }) => {
      const resolution = resolveSession({ cfg, sessionId });
      expect(resolution.sessionKey).toBe(sessionKey);
      const agentId = resolveSessionAgentId({
        sessionKey: resolution.sessionKey,
        config: cfg,
      });
      expect(
        buildOutboundSessionContext({
          cfg,
          sessionKey: resolution.sessionKey,
          agentId,
        }),
      ).toEqual(
        expect.objectContaining({
          key: sessionKey,
          agentId: "exec",
        }),
      );
    });
  });

  it("resolves resumed session transcript path from custom session store directory", async () => {
    await withTempHome(async (home) => {
      const customStoreDir = path.join(home, "custom-state");
      const store = path.join(customStoreDir, "sessions.json");
      writeSessionStoreSeed(store, {
        "agent:main:main": {
          sessionId: "session-custom-123",
          updatedAt: Date.now(),
        },
      });
      mockConfig(home, store);
      const resolveSessionFilePathSpy = vi.spyOn(sessionPathsModule, "resolveSessionFilePath");

      await agentCommand({ message: "resume me", sessionId: "session-custom-123" }, runtime);

      const matchingCall = resolveSessionFilePathSpy.mock.calls.find((call) => call[0] === "session-custom-123");
      expect(matchingCall?.[2]).toEqual(
        expect.objectContaining({
          agentId: "main",
          sessionsDir: customStoreDir,
        }),
      );
    });
  });

  it("does not duplicate agent events from embedded runs", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);

      const assistantEvents: Array<{ runId: string; text?: string }> = [];
      const stop = onAgentEvent((evt) => {
        if (evt.stream !== "assistant") {
          return;
        }
        assistantEvents.push({
          runId: evt.runId,
          text: typeof evt.data?.text === "string" ? evt.data.text : undefined,
        });
      });

      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (params) => {
        const runId = (params as { runId?: string } | undefined)?.runId ?? "run";
        const data = { text: "hello", delta: "hello" };
        (
          params as {
            onAgentEvent?: (evt: { stream: string; data: Record<string, unknown> }) => void;
          }
        ).onAgentEvent?.({ stream: "assistant", data });
        emitAgentEvent({ runId, stream: "assistant", data });
        return {
          payloads: [{ text: "hello" }],
          meta: { agentMeta: { provider: "p", model: "m" } },
        } as never;
      });

      await agentCommand({ message: "hi", to: "+1555" }, runtime);
      stop();

      const matching = assistantEvents.filter((evt) => evt.text === "hello");
      expect(matching).toHaveLength(1);
    });
  });

  it("emits a structured run-level terminal event for the final embedded timeout", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);
      vi.mocked(runEmbeddedPiAgent).mockResolvedValueOnce({
        payloads: [{ text: "Request timed out.", isError: true }],
        meta: {
          durationMs: 5,
          aborted: true,
          stopReason: "timeout",
          abortReason: "request_timeout",
          agentMeta: { sessionId: "s", provider: "p", model: "m" },
        },
      });
      const lifecycle: Array<Record<string, unknown>> = [];
      const stop = onAgentEvent((evt) => {
        if (evt.stream === "lifecycle") {
          lifecycle.push(evt.data);
        }
      });

      await agentCommand({ message: "hi", to: "+1555" }, runtime);
      stop();

      expect(getLastEmbeddedCall()?.deferAttemptTimeoutLifecycle).toBe(true);
      expect(lifecycle.filter((data) => data.phase === "end" || data.phase === "error")).toEqual([
        expect.objectContaining({
          phase: "end",
          aborted: true,
          stopReason: "timeout",
          abortReason: "request_timeout",
        }),
      ]);
    });
  });

  it("forwards the fallback candidate timeout signal into the live embedded attempt", async () => {
    await withTempHome(async (home) => {
      const previousTimeout = process.env.PLAYER_ONE_FALLBACK_CANDIDATE_TIMEOUT_MS;
      const store = path.join(home, "sessions.json");
      const chain = ["xai/primary", "anthropic/bounded", "openai/final"];
      seedRoutingDefaultChain(chain);
      mockConfig(home, store, {
        models: Object.fromEntries(chain.map((model) => [model, {}])),
      });
      process.env.PLAYER_ONE_FALLBACK_CANDIDATE_TIMEOUT_MS = "10";
      vi.mocked(runEmbeddedPiAgent).mockReset();
      let boundedSignal: AbortSignal | undefined;
      vi.mocked(runEmbeddedPiAgent)
        .mockRejectedValueOnce(
          new FailoverError("primary rate limited", {
            reason: "rate_limit",
            provider: "xai",
            status: 429,
          }) as never,
        )
        .mockImplementationOnce(async (params) => {
          boundedSignal = params.abortSignal;
          if (!boundedSignal) {
            throw new Error("candidate timeout signal was not forwarded");
          }
          await new Promise<void>((resolve) => {
            boundedSignal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
          return {
            payloads: [{ text: "candidate timed out", isError: true }],
            meta: {
              aborted: true,
              stopReason: "timeout",
              abortReason: "candidate_timeout",
              agentMeta: { provider: "anthropic", model: "bounded" },
            },
          } as never;
        })
        .mockResolvedValueOnce({
          payloads: [{ text: "fallback answered" }],
          meta: {
            durationMs: 5,
            agentMeta: {
              sessionId: "session-bounded",
              provider: "openai",
              model: "final",
            },
          },
        });

      try {
        await agentCommand(
          {
            message: "test bounded fallback",
            sessionKey: "agent:main:subagent:bounded",
          },
          runtime,
        );
        expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(3);
        expect(boundedSignal?.aborted).toBe(true);
        expect(boundedSignal?.reason?.abortReason).toBe("candidate_timeout");
      } finally {
        if (previousTimeout === undefined) {
          delete process.env.PLAYER_ONE_FALLBACK_CANDIDATE_TIMEOUT_MS;
        } else {
          process.env.PLAYER_ONE_FALLBACK_CANDIDATE_TIMEOUT_MS = previousTimeout;
        }
        resetModelFallbackFixture();
      }
    });
  });

  it("persists a pre-prompt failed user turn before the terminal lifecycle error", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);
      let failedSessionFile = "";
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (params) => {
        failedSessionFile = params.sessionFile;
        await ensureSessionTranscriptHeader({
          sessionFile: params.sessionFile,
          sessionId: params.sessionId,
        });
        expect(
          appendInjectedAssistantMessageToTranscript({
            transcriptPath: params.sessionFile,
            message: "Earlier answer",
          }).ok,
        ).toBe(true);
        throw new FailoverError("model unavailable", {
          reason: "model_not_found",
          provider: "anthropic",
          model: "claude-test-opus-d",
        });
      });
      const order: string[] = [];
      const stopTranscript = onSessionTranscriptUpdate((update) => {
        const message = update.message as { role?: unknown; content?: unknown } | undefined;
        if (message?.role === "user" && JSON.stringify(message.content).includes("first turn")) {
          order.push("user");
        }
      });
      const stopAgent = onAgentEvent((evt) => {
        if (evt.stream === "lifecycle" && evt.data.phase === "error") {
          expect(
            appendInjectedUserMessageToTranscript({
              transcriptPath: failedSessionFile,
              message: "[system] The agent run failed. No detailed error was captured.",
              provenance: { kind: "internal_system" },
              system: {
                type: "run-incomplete",
                severity: "warn",
                data: { runId: "pre-prompt-run" },
              },
              idempotencyKey: "pre-prompt-run:system-error",
            }).ok,
          ).toBe(true);
          order.push("error");
        }
      });

      try {
        await expect(
          agentCommand({ message: "first turn", to: "+1555", runId: "pre-prompt-run" }, runtime),
        ).rejects.toThrow();
      } finally {
        stopTranscript();
        stopAgent();
      }

      expect(order).toEqual(["user", "error"]);
      const persistedMessages = fs
        .readFileSync(failedSessionFile, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              type?: string;
              message?: Record<string, unknown>;
            },
        )
        .filter((entry) => entry.type === "message")
        .map((entry) => entry.message);
      expect(persistedMessages.map((message) => message?.role)).toEqual(["assistant", "user", "user"]);
      expect(persistedMessages[1]).toMatchObject({
        content: "first turn",
        idempotencyKey: "pre-prompt-run",
      });
      expect(persistedMessages[2]).toMatchObject({
        idempotencyKey: "pre-prompt-run:system-error",
        playerOneSystem: { type: "run-incomplete" },
      });
    });
  });

  // A run the draining gateway refuses at admission never started. When the
  // session-input queue holds its input the refusal must not write it, because
  // the queue reads its key in the transcript as proof of delivery and the
  // next process would settle the row without running it (mai, 2026-11-10).
  it.each([
    { holder: "the session-input queue holds", queued: true, userRows: 0, words: "Your message is kept." },
    { holder: "nothing holds", queued: false, userRows: 1, words: "Send it again when Arc is running." },
  ])(
    "writes $userRows user rows for a turn the draining gateway refused that $holder, and says so",
    async ({ queued, userRows, words }) => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        mockConfig(home, store);
        setPlayerOneDbPathForTests(path.join(home, "1p.db"));
        try {
          const sessionKey = "agent:main:main";
          const clientMessageId = `teammate:drain-refused-${queued}`;
          if (queued) {
            createSessionInputQueueStore(getPlayerOneDb()).enqueue({
              sessionKey,
              idempotencyKey: clientMessageId,
              input: { kind: "user", text: "Verdict written" },
            });
          }
          let refusedSessionFile = "";
          vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (params) => {
            refusedSessionFile = params.sessionFile;
            await ensureSessionTranscriptHeader({ sessionFile: params.sessionFile, sessionId: params.sessionId });
            // The session lane's refusal, as `enqueueCommandInLane` raises it.
            throw new GatewayDrainingError();
          });

          await expect(
            agentCommand(
              { message: "Verdict written", sessionKey, clientMessageId, runId: `drain-refused-run-${queued}` },
              runtime,
            ),
          ).rejects.toMatchObject({
            reason: "gateway_restarting",
            presentation: { message: expect.stringContaining(words) },
          });

          const written = fs
            .readFileSync(refusedSessionFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string } })
            .filter((entry) => entry.type === "message" && entry.message?.role === "user");
          expect(written).toHaveLength(userRows);
        } finally {
          closePlayerOneDb();
          setPlayerOneDbPathForTests(null);
        }
      });
    },
  );

  // A steer that restarts the session clears its lane. A queued message whose turn had not begun goes back to the
  // queue, so its turn writes nothing and tells no end; every other cancelled turn ends as before.
  it.each([
    { what: "a steer's restart cancelled in the lane", givenBack: true },
    { what: "a stop cancelled in the lane", forRestart: false },
    { what: "nothing holds in the queue", queued: false },
    { what: "had begun", begun: true },
    { what: "was stopped", stopped: true },
  ])("gives back only a waiting turn: one that $what", async (turn) => {
    const { forRestart = true, queued = true, begun = false, stopped = false, givenBack = false } = turn;
    await withTempHome(async (home) => {
      mockConfig(home, path.join(home, "sessions.json"));
      setPlayerOneDbPathForTests(path.join(home, "1p.db"));
      const errors: unknown[] = [];
      const stopListening = onAgentEvent((evt) => {
        if (evt.stream === "lifecycle" && evt.data.phase === "error") {
          errors.push(evt.data.error);
        }
      });
      try {
        const sessionKey = "agent:main:main";
        const clientMessageId = "teammate:lane-cleared";
        if (queued) {
          createSessionInputQueueStore(getPlayerOneDb()).enqueue({
            sessionKey,
            idempotencyKey: clientMessageId,
            input: { kind: "user", text: "Carry on" },
          });
        }
        const abort = new AbortController();
        let sessionFile = "";
        vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (params) => {
          sessionFile = params.sessionFile;
          await ensureSessionTranscriptHeader({ sessionFile: params.sessionFile, sessionId: params.sessionId });
          if (begun) {
            params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
          }
          if (stopped) {
            abort.abort();
          }
          throw new CommandLaneClearedError(`session:${sessionKey}`, forRestart);
        });

        const ended = agentCommand(
          { message: "Carry on", sessionKey, clientMessageId, runId: "lane-cleared-run", abortSignal: abort.signal },
          runtime,
        );
        await expect(ended).rejects.toMatchObject(
          givenBack ? { code: "TURN_GIVEN_BACK" } : { commandLaneCancelled: true },
        );

        const written = fs
          .readFileSync(sessionFile, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string } })
          .filter((entry) => entry.type === "message" && entry.message?.role === "user");
        expect(written).toHaveLength(givenBack ? 0 : 1);
        expect(errors).toHaveLength(givenBack ? 0 : 1);
      } finally {
        stopListening();
        closePlayerOneDb();
        setPlayerOneDbPathForTests(null);
      }
    });
  });

  // When a Stop leaves the operator's messages waiting, the input queue withdraws a waiting non-composer turn via
  // `withdrawSignal`. Only a turn that has not started (neither `onRunStarted` nor `lifecycle:start`) and was not
  // stopped goes back to the queue without writing a user row or telling a lifecycle error.
  it.each([
    { what: "the input queue withdrew before start", withdrawn: true, givenBack: true },
    { what: "was withdrawn without the queue's withdrawSignal", withdrawn: false, givenBack: false },
    { what: "already committed via onRunStarted", withdrawn: true, startedAtRun: true, givenBack: false },
    { what: "was stopped on abortSignal", withdrawn: true, stopped: true, givenBack: false },
  ])("gives back a withdrawn turn only when $what", async (turn) => {
    const { withdrawn, startedAtRun = false, stopped = false, givenBack } = turn;
    await withTempHome(async (home) => {
      mockConfig(home, path.join(home, "sessions.json"));
      setPlayerOneDbPathForTests(path.join(home, "1p.db"));
      const errors: unknown[] = [];
      const stopListening = onAgentEvent((evt) => {
        if (evt.stream === "lifecycle" && evt.data.phase === "error") {
          errors.push(evt.data.error);
        }
      });
      try {
        const sessionKey = "agent:main:main";
        const clientMessageId = "teammate:lane-withdrawn";
        createSessionInputQueueStore(getPlayerOneDb()).enqueue({
          sessionKey,
          idempotencyKey: clientMessageId,
          input: { kind: "user", text: "Carry on" },
        });
        const abort = new AbortController();
        const withdraw = new AbortController();
        let sessionFile = "";
        let onTurnStartedCount = 0;
        vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (params) => {
          sessionFile = params.sessionFile;
          await ensureSessionTranscriptHeader({ sessionFile: params.sessionFile, sessionId: params.sessionId });
          if (startedAtRun) {
            params.onRunStarted?.();
          }
          if (stopped) {
            abort.abort();
          }
          if (withdrawn) {
            withdraw.abort();
          }
          throw new CommandLaneWithdrawnError(`session:${sessionKey}`);
        });

        const ended = agentCommand(
          {
            message: "Carry on",
            sessionKey,
            clientMessageId,
            runId: "lane-withdrawn-run",
            abortSignal: abort.signal,
            ...(withdrawn ? { withdrawSignal: withdraw.signal } : {}),
            onTurnStarted: () => {
              onTurnStartedCount += 1;
            },
          },
          runtime,
        );
        await expect(ended).rejects.toMatchObject(
          givenBack ? { code: "TURN_GIVEN_BACK" } : { commandLaneCancelled: true },
        );

        const written = fs
          .readFileSync(sessionFile, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string } })
          .filter((entry) => entry.type === "message" && entry.message?.role === "user");
        expect(written).toHaveLength(givenBack ? 0 : 1);
        expect(errors).toHaveLength(givenBack ? 0 : 1);
        expect(onTurnStartedCount).toBe(startedAtRun ? 1 : 0);
      } finally {
        stopListening();
        closePlayerOneDb();
        setPlayerOneDbPathForTests(null);
      }
    });
  });

  // Once pre-turn compaction commits (`onStarted` -> `runStarted = true`), the first model attempt that follows
  // must NOT receive `withdrawSignal`, otherwise aborting it mid-wait throws `CommandLaneWithdrawnError` with
  // `runStarted = true` and loses the message instead of running it.
  it("does not pass withdrawSignal to attempt 0 after pre-turn compaction has committed", async () => {
    const compact = vi.spyOn(compactModule, "compactEmbeddedPiSession").mockImplementationOnce(async (params) => {
      params.onStarted?.();
      return { ok: true, compacted: true } as Awaited<ReturnType<typeof compactModule.compactEmbeddedPiSession>>;
    });
    const walk = vi.spyOn(modelFallbackModule, "runWithModelFallback").mockImplementationOnce(async (params) => {
      await params.beforeUndersizedCandidate?.({
        provider: "anthropic",
        model: "claude-test-opus-d",
        projectedInputTokens: 2_000,
        contextWindowTokens: 1_000,
      });
      const result = await params.run("anthropic", "claude-test-opus-d");
      return { result, provider: "anthropic", model: "claude-test-opus-d", attempts: [] };
    });
    try {
      await withTempHome(async (home) => {
        mockConfig(home, path.join(home, "sessions.json"));
        setPlayerOneDbPathForTests(path.join(home, "1p.db"));
        try {
          const sessionKey = "agent:main:main";
          const clientMessageId = "teammate:post-compaction";
          createSessionInputQueueStore(getPlayerOneDb()).enqueue({
            sessionKey,
            idempotencyKey: clientMessageId,
            input: { kind: "user", text: "After compaction" },
          });
          const withdraw = new AbortController();
          let receivedWithdrawSignal: AbortSignal | undefined;
          let onTurnStartedCount = 0;
          vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (params) => {
            receivedWithdrawSignal = params.withdrawSignal;
            withdraw.abort(new Error("operator takes precedence"));
            if (params.withdrawSignal?.aborted) {
              throw new CommandLaneWithdrawnError(`session:${sessionKey}`);
            }
            return createDefaultAgentResult();
          });

          const res = await agentCommand(
            {
              message: "After compaction",
              sessionKey,
              clientMessageId,
              runId: "post-compaction-run",
              withdrawSignal: withdraw.signal,
              onTurnStarted: () => {
                onTurnStartedCount += 1;
              },
            },
            runtime,
          );
          expect(res).toBeDefined();
          expect(receivedWithdrawSignal).toBeUndefined();
          expect(onTurnStartedCount).toBe(1);
        } finally {
          closePlayerOneDb();
          setPlayerOneDbPathForTests(null);
        }
      });
    } finally {
      walk.mockRestore();
      compact.mockRestore();
      vi.mocked(runEmbeddedPiAgent).mockReset().mockResolvedValue(createDefaultAgentResult());
    }
  });

  // When the primary candidate is skipped without running (so the first dispatched candidate carries a
  // `fallbackTransition` while `runStarted` is still false), it must still receive `withdrawSignal` and give back cleanly.
  it("still passes withdrawSignal and gives back when primary candidate was skipped with fallbackTransition", async () => {
    const walk = vi.spyOn(modelFallbackModule, "runWithModelFallback").mockImplementationOnce(async (params) => {
      const result = await params.run("anthropic", "claude-test-opus-d", {
        fallbackTransition: {
          fromProvider: "openai",
          fromModel: "gpt-test-1",
          toProvider: "anthropic",
          toModel: "claude-test-opus-d",
          reason: "rate_limit",
          attempt: 1,
        },
      });
      return { result, provider: "anthropic", model: "claude-test-opus-d", attempts: [] };
    });
    try {
      await withTempHome(async (home) => {
        mockConfig(home, path.join(home, "sessions.json"));
        setPlayerOneDbPathForTests(path.join(home, "1p.db"));
        try {
          const sessionKey = "agent:main:main";
          const clientMessageId = "teammate:skipped-primary";
          createSessionInputQueueStore(getPlayerOneDb()).enqueue({
            sessionKey,
            idempotencyKey: clientMessageId,
            input: { kind: "user", text: "Skipped primary" },
          });
          const withdraw = new AbortController();
          let receivedWithdrawSignal: AbortSignal | undefined;
          let onTurnStartedCount = 0;
          vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (params) => {
            receivedWithdrawSignal = params.withdrawSignal;
            withdraw.abort(new Error("operator takes precedence"));
            if (params.withdrawSignal?.aborted) {
              throw new CommandLaneWithdrawnError(`session:${sessionKey}`);
            }
            return createDefaultAgentResult();
          });

          await expect(
            agentCommand(
              {
                message: "Skipped primary",
                sessionKey,
                clientMessageId,
                runId: "skipped-primary-run",
                withdrawSignal: withdraw.signal,
                onTurnStarted: () => {
                  onTurnStartedCount += 1;
                },
              },
              runtime,
            ),
          ).rejects.toMatchObject({ code: "TURN_GIVEN_BACK" });
          expect(receivedWithdrawSignal).toBe(withdraw.signal);
          expect(onTurnStartedCount).toBe(0);
        } finally {
          closePlayerOneDb();
          setPlayerOneDbPathForTests(null);
        }
      });
    } finally {
      walk.mockRestore();
      vi.mocked(runEmbeddedPiAgent).mockReset().mockResolvedValue(createDefaultAgentResult());
    }
  });

  // CLI-agent attempts must pass withdrawSignal and onRunStarted into runCliAgent instead of committing
  // onTurnStarted before enqueueCliRun.
  it("passes withdrawSignal and onRunStarted to runCliAgent instead of marking started beforehand", async () => {
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation((provider) => provider === "claude-cli");
    const walk = vi.spyOn(modelFallbackModule, "runWithModelFallback").mockImplementationOnce(async (params) => {
      const result = await params.run("claude-cli", "opus");
      return { result, provider: "claude-cli", model: "opus", attempts: [] };
    });
    try {
      await withTempHome(async (home) => {
        mockConfig(home, path.join(home, "sessions.json"));
        setPlayerOneDbPathForTests(path.join(home, "1p.db"));
        try {
          const sessionKey = "agent:main:main";
          const clientMessageId = "teammate:cli-withdrawn";
          createSessionInputQueueStore(getPlayerOneDb()).enqueue({
            sessionKey,
            idempotencyKey: clientMessageId,
            input: { kind: "user", text: "CLI waiting" },
          });
          const withdraw = new AbortController();
          let onTurnStartedCount = 0;
          let seenStartedAtEntry = -1;
          let seenWithdrawSignal: AbortSignal | undefined;
          runCliAgentSpy.mockImplementationOnce(async (params) => {
            seenStartedAtEntry = onTurnStartedCount;
            seenWithdrawSignal = (params as { withdrawSignal?: AbortSignal }).withdrawSignal;
            withdraw.abort(new Error("operator takes precedence"));
            throw new CommandLaneWithdrawnError(`cli:claude-cli`);
          });

          await expect(
            agentCommand(
              {
                message: "CLI waiting",
                sessionKey,
                clientMessageId,
                runId: "cli-withdrawn-run",
                withdrawSignal: withdraw.signal,
                onTurnStarted: () => {
                  onTurnStartedCount += 1;
                },
              },
              runtime,
            ),
          ).rejects.toMatchObject({ code: "TURN_GIVEN_BACK" });
          expect(seenStartedAtEntry).toBe(0);
          expect(onTurnStartedCount).toBe(0);
          expect(seenWithdrawSignal).toBe(withdraw.signal);
        } finally {
          closePlayerOneDb();
          setPlayerOneDbPathForTests(null);
        }
      });
    } finally {
      walk.mockRestore();
      vi.mocked(modelSelectionModule.isCliProvider).mockReset().mockReturnValue(false);
    }
  });

  // If candidate 0 fails before calling onRunStarted and Stop aborts withdrawSignal before candidate 1
  // starts (either its pre-candidate compaction or its run), candidate 1 must withdraw before markTurnStarted()
  // rather than running unstoppable ahead of the operator.
  it.each(["run", "compact"] as const)(
    "withdraws before marking started on candidate 1 %s after candidate 0 fails before starting",
    async (candidate1Phase) => {
      const compact = vi.spyOn(compactModule, "compactEmbeddedPiSession").mockResolvedValue({
        ok: true,
        compacted: true,
      } as Awaited<ReturnType<typeof compactModule.compactEmbeddedPiSession>>);
      const withdraw = new AbortController();
      const walk = vi.spyOn(modelFallbackModule, "runWithModelFallback").mockImplementationOnce(async (params) => {
        try {
          await params.run("openai", "gpt-test-1");
        } catch {
          // Candidate 0 failed before starting; Stop aborts withdrawSignal before candidate 1 begins.
        }
        withdraw.abort(new Error("operator takes precedence"));
        if (candidate1Phase === "compact") {
          await params.beforeUndersizedCandidate?.({
            provider: "anthropic",
            model: "claude-test-opus-d",
            projectedInputTokens: 2_000,
            contextWindowTokens: 1_000,
          });
        }
        const result = await params.run("anthropic", "claude-test-opus-d", {
          fallbackTransition: {
            fromProvider: "openai",
            fromModel: "gpt-test-1",
            toProvider: "anthropic",
            toModel: "claude-test-opus-d",
            reason: "rate_limit",
            attempt: 1,
          },
        });
        return { result, provider: "anthropic", model: "claude-test-opus-d", attempts: [] };
      });
      try {
        await withTempHome(async (home) => {
          mockConfig(home, path.join(home, "sessions.json"));
          setPlayerOneDbPathForTests(path.join(home, "1p.db"));
          try {
            const sessionKey = "agent:main:main";
            const clientMessageId = `teammate:cand1-withdrawn-${candidate1Phase}`;
            createSessionInputQueueStore(getPlayerOneDb()).enqueue({
              sessionKey,
              idempotencyKey: clientMessageId,
              input: { kind: "user", text: "Candidate 1 withdrawn" },
            });
            let onTurnStartedCount = 0;
            const embeddedSpy = vi.mocked(runEmbeddedPiAgent);
            embeddedSpy.mockReset();
            embeddedSpy.mockRejectedValueOnce(
              new FailoverError("pre-start auth failure", {
                reason: "rate_limit",
                provider: "openai",
                model: "gpt-test-1",
                status: 429,
              }),
            );

            await expect(
              agentCommand(
                {
                  message: "Candidate 1 withdrawn",
                  sessionKey,
                  clientMessageId,
                  runId: `cand1-withdrawn-${candidate1Phase}`,
                  withdrawSignal: withdraw.signal,
                  onTurnStarted: () => {
                    onTurnStartedCount += 1;
                  },
                },
                runtime,
              ),
            ).rejects.toMatchObject({ code: "TURN_GIVEN_BACK" });
            expect(onTurnStartedCount).toBe(0);
            expect(embeddedSpy).toHaveBeenCalledTimes(1);
            expect(compact).not.toHaveBeenCalled();
          } finally {
            closePlayerOneDb();
            setPlayerOneDbPathForTests(null);
          }
        });
      } finally {
        walk.mockRestore();
        compact.mockRestore();
        vi.mocked(runEmbeddedPiAgent).mockReset().mockResolvedValue(createDefaultAgentResult());
      }
    },
  );

  // The queue still has the row in both, yet the next process may not answer the message by itself, so the card must
  // not promise it: a message already in the transcript is settled there, and an entry of Arc's own is nobody's to send.
  it.each([
    {
      turn: "whose message is already in the transcript",
      written: true,
      words: "This turn stopped before it finished. Check what's already done before you try again.",
    },
    {
      turn: "that carries an entry of Arc's own",
      written: false,
      words: "If no answer comes once Arc is running again, send it again.",
    },
  ])("doesn't say the message is kept for a refused turn $turn", async ({ written, words }) => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);
      setPlayerOneDbPathForTests(path.join(home, "1p.db"));
      try {
        const sessionKey = "agent:main:main";
        const clientMessageId = `drain-refused-uncertain-${written}`;
        const text = "Verdict written";
        createSessionInputQueueStore(getPlayerOneDb()).enqueue({
          sessionKey,
          idempotencyKey: clientMessageId,
          input: written ? { kind: "user", text } : { kind: "system", type: "timer-callback", text },
        });
        const run = vi.mocked(runEmbeddedPiAgent);
        run.mockReset();
        if (written) {
          // The model was switched in the middle of the turn, which leaves no attempt: the refusal is all the card sees.
          run.mockImplementationOnce(async (params) => {
            params.onTurnPersisted?.();
            throw new ModelSwitchRequest({
              from: { provider: "anthropic", model: "claude-test-opus-d" },
              target: { provider: "openai", model: "gpt-5.2" },
            });
          });
        }
        run.mockRejectedValueOnce(new GatewayDrainingError());

        await expect(
          agentCommand(
            {
              message: text,
              sessionKey,
              clientMessageId,
              runId: `${clientMessageId}-run`,
              ...(written
                ? {}
                : { inputSystemEntry: { type: "timer-callback" as const, text, idempotencyKey: clientMessageId } }),
            },
            runtime,
          ),
        ).rejects.toMatchObject({
          reason: "gateway_restarting",
          presentation: { message: expect.stringContaining(words) },
        });
        expect(run).toHaveBeenCalledTimes(written ? 2 : 1);
      } finally {
        closePlayerOneDb();
        setPlayerOneDbPathForTests(null);
      }
    });
  });

  // An attempt that failed may have done something, also one that says nothing of its start, as a command-line model's.
  it.each([
    { what: "a second attempt", attempts: 1, waitsIn: "run", givenBack: false },
    { what: "a compaction after an attempt", attempts: 1, waitsIn: "compact", givenBack: false },
    { what: "a compaction before any attempt", attempts: 0, waitsIn: "compact", givenBack: true },
  ])("gives back a turn cancelled in the lane at $what: $givenBack", async ({ attempts, waitsIn, givenBack }) => {
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation((provider) => provider === "claude-cli");
    const cleared = new CommandLaneClearedError("session:agent:main:main", true);
    const compact = vi.spyOn(compactModule, "compactEmbeddedPiSession").mockRejectedValue(cleared);
    const walk = vi.spyOn(modelFallbackModule, "runWithModelFallback").mockImplementation(async (params) => {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        await params.run("claude-cli", "opus").catch(() => undefined);
      }
      if (waitsIn === "run") {
        await params.run("anthropic", "claude-test-opus-d");
      }
      await params.beforeUndersizedCandidate?.({
        provider: "anthropic",
        model: "claude-test-opus-d",
        projectedInputTokens: 2_000,
        contextWindowTokens: 1_000,
      });
      throw new Error("the walk went on past the cancelled lane");
    });
    try {
      await withTempHome(async (home) => {
        mockConfig(home, path.join(home, "sessions.json"));
        setPlayerOneDbPathForTests(path.join(home, "1p.db"));
        try {
          const sessionKey = "agent:main:main";
          const clientMessageId = "teammate:lane-cleared-later";
          createSessionInputQueueStore(getPlayerOneDb()).enqueue({
            sessionKey,
            idempotencyKey: clientMessageId,
            input: { kind: "user", text: "Carry on" },
          });
          runCliAgentSpy.mockRejectedValue(new Error("the program failed"));
          vi.mocked(runEmbeddedPiAgent).mockRejectedValueOnce(cleared);

          await expect(
            agentCommand({ message: "Carry on", sessionKey, clientMessageId, runId: "lane-cleared-later" }, runtime),
          ).rejects.toMatchObject(givenBack ? { code: "TURN_GIVEN_BACK" } : { commandLaneCancelled: true });
          expect(runCliAgentSpy).toHaveBeenCalledTimes(attempts);
          expect(compact).toHaveBeenCalledTimes(waitsIn === "compact" ? 1 : 0);
        } finally {
          closePlayerOneDb();
          setPlayerOneDbPathForTests(null);
        }
      });
    } finally {
      walk.mockRestore();
      compact.mockRestore();
      vi.mocked(runEmbeddedPiAgent).mockReset().mockResolvedValue(createDefaultAgentResult());
    }
  });

  // The queue holds the message in all three, and the refusal is the second model's. A first model that only rested ran
  // nothing, so the message is left to the next process. One that was started may have called tools, so the message is
  // written, which is what keeps the next process from running it again.
  it.each([
    { first: "rested", ranBefore: false, userRows: 0, words: "Your message is kept." },
    { first: "ran and failed", ranBefore: true, userRows: 1, words: "Check what's already done before you try again." },
    { first: "ran as a program and failed", ranBefore: true, userRows: 1, words: "Check what's already done" },
  ])("writes $userRows user rows when the first model $first and a stopping gateway refuses the next", async (turn) => {
    const ensureStore = vi.mocked(authProfilesModule.ensureAuthProfileStore);
    const previousStore = ensureStore.getMockImplementation();
    const run = vi.mocked(runEmbeddedPiAgent);
    const asProgram = turn.first === "ran as a program and failed";
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:main:main";
      const clientMessageId = `drain-refused-second-model-${turn.first.replaceAll(" ", "-")}`;
      seedConnectedRoutingDefaultChain(["anthropic/claude-test-opus-d", "openai/gpt-5.2"]);
      mockConfig(home, store, {
        models: { "anthropic/claude-test-opus-d": {}, "openai/gpt-5.2": {}, "claude-cli/opus": {} },
      });
      setPlayerOneDbPathForTests(path.join(home, "1p.db"));
      try {
        createSessionInputQueueStore(getPlayerOneDb()).enqueue({
          sessionKey,
          idempotencyKey: clientMessageId,
          input: { kind: "user", text: "Verdict written" },
        });
        if (turn.first === "rested") {
          ensureStore.mockReturnValue({
            version: 1,
            profiles: { "anthropic:default": { type: "api_key", provider: "anthropic", key: "test-key" } },
            usageStats: {
              "anthropic:default": {
                usageCooldownUntil: Date.now() + 24 * 60 * 60_000,
                usageCooldownReason: "weekly-limit",
              },
            },
            // In use and placed for chat, so resting is the only thing that keeps it out.
            arcUse: { "anthropic:default": { allowed: true, by: "operator", at: "2026-12-24T07:00:00Z" } },
            accountPlace: { "anthropic:default": "routable" },
          });
        }
        if (asProgram) {
          vi.mocked(modelSelectionModule.isCliProvider).mockImplementation((provider) => provider === "claude-cli");
          writeSessionStoreSeed(store, {
            [sessionKey]: {
              sessionId: "session-drain-refused-program",
              updatedAt: Date.now(),
              providerOverride: "claude-cli",
              modelOverride: "opus",
            },
          });
          runCliAgentSpy.mockRejectedValueOnce(new Error("the program stopped"));
        }
        run.mockReset();
        if (turn.first === "ran and failed") {
          run.mockRejectedValueOnce(new Error("the stream broke"));
        }
        let refusedSessionFile = "";
        run.mockImplementationOnce(async (params) => {
          refusedSessionFile = params.sessionFile;
          await ensureSessionTranscriptHeader({ sessionFile: params.sessionFile, sessionId: params.sessionId });
          throw new GatewayDrainingError();
        });

        const failure = await agentCommand(
          { message: "Verdict written", sessionKey, clientMessageId, runId: `${clientMessageId}-run` },
          runtime,
        ).catch((error: unknown) => error);
        expect(failure).toMatchObject({
          reason: "gateway_restarting",
          presentation: { message: expect.stringContaining(turn.words), action: { path: "/" } },
        });
        if (turn.first === "rested") {
          expect((failure as ModelFallbackFailureError).attempts[0]?.reason).toBe("rate_limit");
        }

        // What each case rests on: whether a model was started before the refused one.
        expect(run).toHaveBeenCalledTimes(turn.first === "ran and failed" ? 2 : 1);
        expect(runCliAgentSpy).toHaveBeenCalledTimes(asProgram ? 1 : 0);
        const written = fs
          .readFileSync(refusedSessionFile, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string } })
          .filter((entry) => entry.type === "message" && entry.message?.role === "user");
        expect(written).toHaveLength(turn.userRows);
      } finally {
        if (previousStore) {
          ensureStore.mockImplementation(previousStore);
        }
        vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
        closePlayerOneDb();
        setPlayerOneDbPathForTests(null);
      }
    });
  });

  it("keeps an attempt timeout non-terminal when the embedded runner recovers", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);
      const lifecycle: Array<Record<string, unknown>> = [];
      const stop = onAgentEvent((evt) => {
        if (evt.stream === "lifecycle") {
          lifecycle.push(evt.data);
        }
      });
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (params) => {
        const attemptTimeout = {
          phase: "attempt_timeout",
          aborted: true,
          stopReason: "timeout",
          abortReason: "request_timeout",
        };
        params.onAgentEvent?.({ stream: "lifecycle", data: attemptTimeout });
        emitAgentEvent({
          runId: params.runId,
          stream: "lifecycle",
          data: attemptTimeout,
        });
        return createDefaultAgentResult();
      });

      await agentCommand({ message: "hi", to: "+1555" }, runtime);
      stop();

      expect(lifecycle.filter((data) => data.phase === "attempt_timeout")).toHaveLength(1);
      expect(lifecycle.filter((data) => data.phase === "end" || data.phase === "error")).toEqual([
        expect.objectContaining({ phase: "end", aborted: false }),
      ]);
    });
  });

  it("uses provider/model from the Model Router default chain", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      seedRoutingDefaultChain(["openai/gpt-4.1-mini"]);
      mockConfig(home, store, {
        models: {
          "anthropic/claude-test-opus-d": {},
          "openai/gpt-4.1-mini": {},
        },
      });

      await agentCommand({ message: "hi", to: "+1555" }, runtime);

      expectLastRunProviderModel("openai", "gpt-4.1-mini");
    });
  });

  it("routes a run as the project its ingress names, in place of the session's filing", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      seedRoutingDefaultChain(["openai/gpt-4.1-mini"]);
      mockConfig(home, store, { models: { "openai/gpt-4.1-mini": {} } });
      const route = vi.spyOn(routerModule, "resolveRoute");
      try {
        await agentCommand(
          { message: "hi", to: "+1555", runContext: { routing: { surface: "fold", projectId: "p-space" } } },
          runtime,
        );
        // The turn's own route is the call naming its session; other lookups ask for an agent's defaults.
        const turnProjects = () =>
          route.mock.calls.flatMap(([params]) => (params.context.sessionId ? [params.context.projectId] : []));
        const named = turnProjects();
        expect(named.length).toBeGreaterThan(0);
        expect(named.every((projectId) => projectId === "p-space")).toBe(true);

        route.mockClear();
        await agentCommand({ message: "hi", to: "+1555" }, runtime);
        const filed = turnProjects();
        expect(filed.length).toBeGreaterThan(0);
        expect(filed).not.toContain("p-space");
      } finally {
        route.mockRestore();
      }
    });
  });

  describe("a chat started on Auto", () => {
    let auto: MockInstance<typeof autoModelRunModule.runAutoModel> | undefined;
    let work: MockInstance<typeof autoModelRunModule.autoWorkChoices> | undefined;
    // Auto starts only while the rule lets it choose a chat model by itself (available.ts); these cases have one.
    let routableChoice: MockInstance<typeof autoModelAvailableModule.autoHasRoutableChoice> | undefined;
    beforeEach(() => {
      routableChoice = vi.spyOn(autoModelAvailableModule, "autoHasRoutableChoice").mockReturnValue(true);
    });
    afterEach(() => {
      auto?.mockRestore();
      auto = undefined;
      work?.mockRestore();
      work = undefined;
      routableChoice?.mockRestore();
      routableChoice = undefined;
    });

    it("does not start, asks no decision model and keeps the chat on Auto, while no chat model is used automatically", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": { sessionId: "session-auto-nothing", updatedAt: Date.now(), autoModelPending: true },
        });
        seedRoutingDefaultChain(["openai/gpt-4.1-mini"]);
        mockConfig(home, store, { models: { "openai/gpt-4.1-mini": {} } });
        routableChoice?.mockReturnValue(false);
        const spy = vi.spyOn(autoModelRunModule, "runAutoModel");
        auto = spy;

        await agentCommand({ message: "hi", sessionKey: "agent:main:main" }, runtime);

        // The turn takes routing's own answer (a route written on purpose here; with nothing at all, the
        // "Select a model" refusal), and Auto is still the chat's choice once something is used automatically.
        expect(spy).not.toHaveBeenCalled();
        expectLastRunProviderModel("openai", "gpt-4.1-mini");
        const saved = readSessionStore<Record<string, unknown>>(store)["agent:main:main"];
        expect(saved).toMatchObject({ autoModelPending: true });
        expect(saved).not.toHaveProperty("modelOverride");
        expect(saved).not.toHaveProperty("autoModelAsked");
      });
    });

    it("hands Auto routing's level for each model, so its effort starts there", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": { sessionId: "session-auto-effort", updatedAt: Date.now(), autoModelPending: true },
        });
        seedRoutingDefaultChain(["anthropic/claude-test-opus-d[high]"]);
        mockConfig(home, store, { models: { "anthropic/claude-test-opus-d": {} } });
        const spy = vi.spyOn(autoModelRunModule, "runAutoModel").mockResolvedValue({ kind: "kept", reason: "failed" });
        auto = spy;

        await agentCommand({ message: "Plan the migration", sessionKey: "agent:main:main" }, runtime);

        const params = spy.mock.calls[0][0];
        expect(params.routeThinking).toEqual({ "anthropic/claude-test-opus-d": "high" });
        // The level a run of the model takes with no level of the chat's own:
        // the entry's, which beats every default below it.
        expect(params.effortBaseline?.("anthropic", "claude-test-opus-d", "high")).toBe("high");
        expect(typeof params.effortBaseline?.("anthropic", "claude-test-opus-d", undefined)).toBe("string");
      });
    });

    it("pins Auto's choice and effort before the first turn, marked as Auto's, and asks only once", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": { sessionId: "session-auto", updatedAt: Date.now(), autoModelPending: true },
        });
        seedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
        mockConfig(home, store, { models: { "anthropic/claude-test-opus-d": {}, "openai/gpt-5.2": {} } });
        vi.mocked(loadModelCatalog).mockResolvedValueOnce([
          { id: "claude-test-opus-d", name: "Opus", provider: "anthropic" },
          { id: "gpt-5.2", name: "GPT-5.2", provider: "openai" },
        ]);
        const spy = vi.spyOn(autoModelRunModule, "runAutoModel").mockResolvedValue({
          kind: "chosen",
          key: "gpt-5.2",
          provider: "openai",
          model: "gpt-5.2",
          thinking: "high",
          probability: 0.82,
          ranked: [{ key: "gpt-5.2", probability: 0.82 }],
          decidedBy: "typesafe/jev-1.13.0",
          latencyMs: 300,
        });
        auto = spy;

        const announced: string[] = [];
        const stopListening = onSessionLifecycleEvent((event) => announced.push(`${event.sessionKey}:${event.reason}`));
        await agentCommand({ message: "Refactor the billing module", sessionKey: "agent:main:main" }, runtime);
        stopListening();

        // An open chat is told at once, so its picker shows the model the turn runs on.
        expect(announced).toContain("agent:main:main:auto-model");
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0][0]).toMatchObject({ prompt: expect.stringContaining("Refactor the billing module") });
        expectLastRunProviderModel("openai", "gpt-5.2");
        // The first turn already runs at Auto's level, not routing's: the
        // chat's level was read before Auto asked, so it ran one turn late and
        // the transcript showed the change as an effort divider.
        expect(getLastEmbeddedCall()?.thinkLevel).toBe("high");
        const saved = readSessionStore<Record<string, unknown>>(store)["agent:main:main"];
        expect(saved).toMatchObject({
          providerOverride: "openai",
          modelOverride: "gpt-5.2",
          modelInitiatedBy: "auto",
          thinkingLevel: "high",
        });
        expect(saved).not.toHaveProperty("autoModelPending");

        await agentCommand({ message: "And the tests", sessionKey: "agent:main:main" }, runtime);
        expect(spy).toHaveBeenCalledTimes(1);
      });
    });

    it.each([
      ["takes off a fast mode turned on before", { fastMode: true, fastModeCostShown: true }, undefined],
      ["leaves a fast mode turned off", { fastMode: false }, false],
    ])("%s when Auto pins its model, in the stored chat too", async (_name, fast, kept) => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": { sessionId: "session-auto-fast", updatedAt: Date.now(), ...fast },
        });
        seedRoutingDefaultChain(["openai/gpt-4.1-mini"]);
        writeRoutingTable({ default: { auto: true, models: ["openai/gpt-4.1-mini", "openai/gpt-5.2"] } });
        mockConfig(home, store, { models: { "openai/gpt-4.1-mini": {}, "openai/gpt-5.2": {} } });
        // The run keeps a pinned model only when the catalogue has it.
        vi.mocked(loadModelCatalog).mockResolvedValue([
          { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
          { id: "gpt-5.2", name: "GPT-5.2", provider: "openai" },
        ]);
        auto = vi.spyOn(autoModelRunModule, "runAutoModel").mockResolvedValue({
          kind: "chosen",
          key: "gpt-5.2",
          provider: "openai",
          model: "gpt-5.2",
          probability: 0.82,
          ranked: [{ key: "gpt-5.2", probability: 0.82 }],
          decidedBy: "typesafe/jev-1.13.0",
          latencyMs: 300,
        });

        await agentCommand({ message: "hi", sessionKey: "agent:main:main" }, runtime);

        expectLastRunProviderModel("openai", "gpt-5.2");
        expect(getLastEmbeddedCall()?.chatFastMode).toBeUndefined();
        expect(getLastEmbeddedCall()?.fastMode).toBe(kept);
        const saved = readSessionStore<Record<string, unknown>>(store)["agent:main:main"];
        expect(saved).toMatchObject({ modelOverride: "gpt-5.2", modelInitiatedBy: "auto" });
        expect(saved?.fastMode).toBe(kept);
        expect(saved?.fastModeCostShown).toBeUndefined();
      });
    });

    it("runs on routing's model, and asks no more, when Auto keeps it", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": { sessionId: "session-auto", updatedAt: Date.now(), autoModelPending: true },
        });
        seedRoutingDefaultChain(["openai/gpt-4.1-mini"]);
        mockConfig(home, store, { models: { "openai/gpt-4.1-mini": {} } });
        const spy = vi
          .spyOn(autoModelRunModule, "runAutoModel")
          .mockResolvedValue({ kind: "kept", reason: "failed", detail: "no decision model provider is connected" });
        auto = spy;

        await agentCommand({ message: "hi", sessionKey: "agent:main:main" }, runtime);

        expect(spy).toHaveBeenCalledTimes(1);
        expectLastRunProviderModel("openai", "gpt-4.1-mini");
        const saved = readSessionStore<Record<string, unknown>>(store)["agent:main:main"];
        expect(saved).not.toHaveProperty("autoModelPending");
        expect(saved).not.toHaveProperty("modelOverride");
      });
    });

    it("asks once for a chat its route makes an Auto pick, narrowed to the pick's models", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": { sessionId: "session-routed-auto", updatedAt: Date.now() },
        });
        seedRoutingDefaultChain(["openai/gpt-4.1-mini"]);
        writeRoutingTable({ default: { auto: true, models: ["openai/gpt-4.1-mini", "openai/gpt-5.2"] } });
        mockConfig(home, store, { models: { "openai/gpt-4.1-mini": {}, "openai/gpt-5.2": {} } });
        const spy = vi.spyOn(autoModelRunModule, "runAutoModel").mockResolvedValue({
          kind: "kept",
          reason: "unsure",
          detail: "gpt-5.2 at 0.21",
          ranked: [{ key: "gpt-5.2", probability: 0.21 }],
          decidedBy: "typesafe/jev-1.13.0",
        });
        auto = spy;

        await agentCommand({ message: "hi", sessionKey: "agent:main:main" }, runtime);
        await agentCommand({ message: "again", sessionKey: "agent:main:main" }, runtime);

        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0][0]).toMatchObject({ narrowTo: ["openai/gpt-4.1-mini", "openai/gpt-5.2"] });
        expectLastRunProviderModel("openai", "gpt-4.1-mini");
        const saved = readSessionStore<Record<string, unknown>>(store)["agent:main:main"];
        expect(saved).toMatchObject({ autoModelAsked: true });
        expect(saved).not.toHaveProperty("modelOverride");
      });
    });

    // Frank (2026-11-16): the operator's routes come before Auto's own choice.
    // Choosing Auto in a chat's picker is a pick for that chat alone: it
    // overrides the agent's own chain there, other chats keep it, and the
    // route for the kind of work a run declares still serves that run.
    const routesTable = {
      rules: [
        { id: "code", when: [{ provider: "scope", value: "coding" }], use: { models: ["openai/gpt-5.2"] } },
        { id: "main-chain", when: [{ provider: "agent", value: "main" }], use: { models: ["openai/gpt-4.1-mini"] } },
      ],
      // A third model, so a run on the agent's chain cannot pass through the default.
      default: { models: ["anthropic/claude-test-opus-d"] },
    };
    const routedModels = { "openai/gpt-4.1-mini": {}, "openai/gpt-5.2": {}, "anthropic/claude-test-opus-d": {} };
    const routedCatalogue = [
      { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
      { id: "gpt-5.2", name: "GPT-5.2", provider: "openai" },
      { id: "claude-test-opus-d", name: "Opus", provider: "anthropic" },
    ];

    it("lets the route for the kind of work the run declares serve it, asking nothing and pinning nothing", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": { sessionId: "session-auto-coding", updatedAt: Date.now(), autoModelPending: true },
        });
        writeRoutingTable(routesTable);
        mockConfig(home, store, { models: routedModels });
        const spy = vi.spyOn(autoModelRunModule, "runAutoModel");
        auto = spy;

        await agentCommand(
          {
            message: "Fix the failing test",
            sessionKey: "agent:main:main",
            runContext: { routing: { scope: "coding" } },
          },
          runtime,
        );

        expect(spy).not.toHaveBeenCalled();
        expectLastRunProviderModel("openai", "gpt-5.2");
        const saved = readSessionStore<Record<string, unknown>>(store)["agent:main:main"];
        expect(saved).toMatchObject({ autoModelChoice: { via: "route", model: "openai/gpt-5.2", route: "coding" } });
        expect(saved).not.toHaveProperty("modelOverride");
        expect(saved).not.toHaveProperty("autoModelPending");
      });
    });

    it("overrides the agent's own chain for a chat started on Auto, matching its work to the routes in one call", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": { sessionId: "session-auto-agent", updatedAt: Date.now(), autoModelPending: true },
          "agent:main:other": { sessionId: "session-agent-chain", updatedAt: Date.now() },
        });
        writeRoutingTable(routesTable);
        mockConfig(home, store, { models: routedModels });
        vi.mocked(loadModelCatalog).mockResolvedValue(routedCatalogue);
        const codingRoute = {
          scope: "coding",
          ruleId: "code",
          serve: { pin: { provider: "openai", model: "gpt-5.2" } },
        };
        work = vi.spyOn(autoModelRunModule, "autoWorkChoices").mockReturnValue([codingRoute]);
        const spy = vi.spyOn(autoModelRunModule, "runAutoModel").mockResolvedValue({
          kind: "chosen",
          key: "openai/gpt-5.2",
          provider: "openai",
          model: "gpt-5.2",
          probability: 0.9,
          ranked: [{ key: "openai/gpt-5.2", probability: 0.9 }],
          route: { scope: "coding", ruleId: "code" },
          decidedBy: "typesafe/jev-1.13.0",
          latencyMs: 250,
        });
        auto = spy;

        await agentCommand({ message: "Refactor the billing module", sessionKey: "agent:main:main" }, runtime);

        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0][0]).toMatchObject({ workRoutes: [codingRoute] });
        expect(spy.mock.calls[0][0]).not.toHaveProperty("narrowTo");
        expectLastRunProviderModel("openai", "gpt-5.2");
        const saved = readSessionStore<Record<string, unknown>>(store)["agent:main:main"];
        expect(saved).toMatchObject({
          modelOverride: "gpt-5.2",
          modelInitiatedBy: "auto",
          autoModelChoice: { via: "classified", model: "openai/gpt-5.2", route: "coding", rule: "code" },
        });

        // Another chat with the same agent keeps the agent's chain, and Auto is not asked for it.
        await agentCommand({ message: "Refactor the billing module", sessionKey: "agent:main:other" }, runtime);
        expect(spy).toHaveBeenCalledTimes(1);
        expectLastRunProviderModel("openai", "gpt-4.1-mini");
      });
    });

    // Frank (2026-11-16): an agent's Auto start never overrides the operator's rule. A worker, a sub-agent or a
    // teammate an agent starts on Auto is served by the operator's rule that matches it, and Auto asks nothing.
    it("lets the operator's rule serve a chat an agent started on Auto, asking nothing and pinning nothing", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": {
            sessionId: "session-agent-started-auto",
            updatedAt: Date.now(),
            autoModelPending: true,
            autoModelStartedByAgent: true,
          },
        });
        writeRoutingTable(routesTable);
        mockConfig(home, store, { models: routedModels });
        vi.mocked(loadModelCatalog).mockResolvedValue(routedCatalogue);
        work = vi.spyOn(autoModelRunModule, "autoWorkChoices");
        const spy = vi.spyOn(autoModelRunModule, "runAutoModel");
        auto = spy;

        await agentCommand({ message: "Refactor the billing module", sessionKey: "agent:main:main" }, runtime);

        expect(spy).not.toHaveBeenCalled();
        expectLastRunProviderModel("openai", "gpt-4.1-mini");
        const saved = readSessionStore<Record<string, unknown>>(store)["agent:main:main"];
        expect(saved).not.toHaveProperty("modelOverride");
        expect(saved).not.toHaveProperty("autoModelChoice");
        expect(saved).not.toHaveProperty("autoModelPending");
        expect(saved).not.toHaveProperty("autoModelStartedByAgent");
      });
    });

    it("resolves a rule set to Auto pick in one step, among its own models, and never asks the kind of work", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": { sessionId: "session-rule-auto", updatedAt: Date.now() },
        });
        writeRoutingTable({
          rules: [
            {
              id: "main-auto",
              when: [{ provider: "agent", value: "main" }],
              use: { auto: true, models: ["openai/gpt-4.1-mini", "openai/gpt-5.2"] },
            },
            { id: "code", when: [{ provider: "scope", value: "coding" }], use: { models: ["openai/gpt-5.2"] } },
          ],
          default: { models: ["openai/gpt-4.1-mini"] },
        });
        mockConfig(home, store, { models: routedModels });
        work = vi.spyOn(autoModelRunModule, "autoWorkChoices");
        const spy = vi.spyOn(autoModelRunModule, "runAutoModel").mockResolvedValue({ kind: "kept", reason: "failed" });
        auto = spy;

        await agentCommand({ message: "Refactor the billing module", sessionKey: "agent:main:main" }, runtime);
        await agentCommand({ message: "And the tests", sessionKey: "agent:main:main" }, runtime);

        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0][0]).toMatchObject({
          matchedRuleId: "main-auto",
          narrowTo: ["openai/gpt-4.1-mini", "openai/gpt-5.2"],
        });
        expect(spy.mock.calls[0][0]).not.toHaveProperty("workRoutes");
        expect(work).not.toHaveBeenCalled();
      });
    });

    it("never asks over the operator's own pick, even on a chat started on Auto", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": {
            sessionId: "session-auto-pinned",
            updatedAt: Date.now(),
            autoModelPending: true,
            providerOverride: "openai",
            modelOverride: "gpt-5.2",
          },
        });
        writeRoutingTable(routesTable);
        mockConfig(home, store, { models: routedModels });
        vi.mocked(loadModelCatalog).mockResolvedValue(routedCatalogue);
        const spy = vi.spyOn(autoModelRunModule, "runAutoModel");
        auto = spy;

        await agentCommand({ message: "Refactor the billing module", sessionKey: "agent:main:main" }, runtime);

        expect(spy).not.toHaveBeenCalled();
        expectLastRunProviderModel("openai", "gpt-5.2");
      });
    });

    // An arc's main chat sets its own effort at setup (models, action switch).
    // Its route's Auto pick asks later, on the first turn that comes through
    // the agent command, and read a manager's one-line report as the prompt
    // (mai, 2026-11-10): it must pin the model and leave the chat's level.
    // Auto answers `medium` here, which is neither the level the chat set
    // (`high`) nor these models' own default, so no case passes by default.
    const reasoningCatalogue = [
      { id: "claude-test-opus-d", name: "Opus", provider: "anthropic", reasoning: true },
      { id: "claude-test-sonnet", name: "Sonnet", provider: "anthropic", reasoning: true },
    ];
    const reasoningModels = { "anthropic/claude-test-opus-d": {}, "anthropic/claude-test-sonnet": {} };
    const autoChoosesSonnetAtMedium = () =>
      vi.spyOn(autoModelRunModule, "runAutoModel").mockResolvedValue({
        kind: "chosen",
        key: "claude-test-sonnet",
        provider: "anthropic",
        model: "claude-test-sonnet",
        thinking: "medium",
        probability: 0.96,
        ranked: [{ key: "claude-test-sonnet", probability: 0.96 }],
        decidedBy: "typesafe/jev-1.13.0",
        latencyMs: 182,
      });
    const savedEntry = (store: string) => readSessionStore<Record<string, unknown>>(store)["agent:main:main"];

    it("keeps the level a chat set for itself when its route's Auto pick pins the model, and runs at it", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": { sessionId: "session-own-level-auto", updatedAt: Date.now(), thinkingLevel: "high" },
        });
        seedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
        writeRoutingTable({ default: { auto: true, models: Object.keys(reasoningModels) } });
        mockConfig(home, store, { models: reasoningModels });
        vi.mocked(loadModelCatalog).mockResolvedValue(reasoningCatalogue);
        auto = autoChoosesSonnetAtMedium();

        await agentCommand({ message: "T-5712 done, the sheet is in work/.", sessionKey: "agent:main:main" }, runtime);

        expect(auto).toHaveBeenCalledTimes(1);
        expectLastRunProviderModel("anthropic", "claude-test-sonnet");
        expect(savedEntry(store)).toMatchObject({
          modelOverride: "claude-test-sonnet",
          modelInitiatedBy: "auto",
          autoModelAsked: true,
          thinkingLevel: "high",
        });

        // The level holds on the turns after it, with Auto not asked again.
        await agentCommand({ message: "The checker passed it.", sessionKey: "agent:main:main" }, runtime);
        expect(auto).toHaveBeenCalledTimes(1);
        expectLastRunProviderModel("anthropic", "claude-test-sonnet");
        expect(getLastEmbeddedCall()?.thinkLevel).toBe("high");
      });
    });

    it("gives a chat with no level of its own the effort its route's Auto pick chose", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": { sessionId: "session-no-level-auto", updatedAt: Date.now() },
        });
        seedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
        writeRoutingTable({ default: { auto: true, models: Object.keys(reasoningModels) } });
        mockConfig(home, store, { models: reasoningModels });
        vi.mocked(loadModelCatalog).mockResolvedValue(reasoningCatalogue);
        auto = autoChoosesSonnetAtMedium();

        await agentCommand({ message: "T-5712 done, the sheet is in work/.", sessionKey: "agent:main:main" }, runtime);
        expect(savedEntry(store)).toMatchObject({ modelOverride: "claude-test-sonnet", thinkingLevel: "medium" });

        await agentCommand({ message: "The checker passed it.", sessionKey: "agent:main:main" }, runtime);
        expect(getLastEmbeddedCall()?.thinkLevel).toBe("medium");
      });
    });

    it("gives a chat started on Auto the effort Auto chose, over a level it held before", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          "agent:main:main": {
            sessionId: "session-started-on-auto",
            updatedAt: Date.now(),
            autoModelPending: true,
            thinkingLevel: "high",
          },
        });
        seedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
        mockConfig(home, store, { models: reasoningModels });
        vi.mocked(loadModelCatalog).mockResolvedValue(reasoningCatalogue);
        auto = autoChoosesSonnetAtMedium();

        await agentCommand({ message: "Refactor the billing module", sessionKey: "agent:main:main" }, runtime);
        expect(savedEntry(store)).toMatchObject({ modelOverride: "claude-test-sonnet", thinkingLevel: "medium" });

        await agentCommand({ message: "And the tests", sessionKey: "agent:main:main" }, runtime);
        expect(getLastEmbeddedCall()?.thinkLevel).toBe("medium");
      });
    });

    it("never asks for a chat that was not started on Auto", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        seedRoutingDefaultChain(["openai/gpt-4.1-mini"]);
        mockConfig(home, store, { models: { "openai/gpt-4.1-mini": {} } });
        const spy = vi.spyOn(autoModelRunModule, "runAutoModel");
        auto = spy;

        await agentCommand({ message: "hi", to: "+1555" }, runtime);

        expect(spy).not.toHaveBeenCalled();
      });
    });
  });

  it("fails a Fold request whose account's terms rule out background use, and never moves it to another account", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      // The instance's default route is on NVIDIA's free trial, whose terms rule
      // out unattended work (agents/model-picks.ts): Fold, which no person
      // watches, gets no model rather than another account's.
      seedRoutingDefaultChain(["nvidia/deepseek-ai/deepseek-v4.1-flash"]);
      mockConfig(home, store);
      // The account the chain names is connected; its terms, not a missing connection, are what refuse the job.
      upsertProvider({ id: "nvidia", type: "nvidia", enabled: true, discovery: false }, "operator");
      await expect(
        agentCommand(
          {
            message: "summarise this file",
            sessionKey: "agent:main:fold-1",
            runContext: { routing: { surface: "fold" } },
          },
          runtime,
        ),
      ).rejects.toThrow(
        "This account's terms don't allow background use, so Fold has no model. Add a routing rule for Fold to choose one.",
      );
      expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
    });
  });

  describe("voice model routing", () => {
    afterEach(() => {
      resetModelFallbackFixture();
      resetVoiceRoutingSessionsForTests();
    });

    it("logs one decision line per turn: the operator's pin, then the voice route over it", async () => {
      const lines: string[] = [];
      const push = (line: string) => lines.push(line);
      decisionLogTesting.setBaseForTest({ info: push, warn: push, error: push });
      try {
        await withTempHome(async (home) => {
          const store = path.join(home, "sessions.json");
          const sessionKey = "agent:main:voice:decision-line";
          writeSessionStoreSeed(store, {
            [sessionKey]: {
              sessionId: "session-decision-line",
              updatedAt: Date.now(),
              providerOverride: "openai",
              modelOverride: "gpt-4.1-mini",
            },
          });
          seedRoutingDefaultChain(["anthropic/claude-test-sonnet"]);
          writeRoutingTable({
            rules: [
              {
                id: "voice-calls",
                when: [{ provider: "surface", value: "voice" }],
                use: { models: ["anthropic/claude-haiku-4-5-20251001"] },
              },
            ],
            default: { models: ["anthropic/claude-test-sonnet"] },
          });
          mockConfig(home, store, {
            models: {
              "anthropic/claude-haiku-4-5-20251001": {},
              "anthropic/claude-test-sonnet": {},
              "openai/gpt-4.1-mini": {},
            },
          });
          vi.mocked(loadModelCatalog).mockResolvedValue([
            { id: "claude-haiku-4-5-20251001", name: "Haiku", provider: "anthropic" },
            { id: "claude-test-sonnet", name: "Sonnet", provider: "anthropic" },
            { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
          ]);

          await agentCommand({ message: "a chat turn", sessionKey }, runtime);
          beginVoiceRoutingSession({ sessionKey, instanceId: "call-1" });
          await agentCommand(
            { message: "voice turn", sessionKey, runContext: { routing: { surface: "voice", voiceMode: true } } },
            runtime,
          );

          const decisions = lines.filter((line) => line.includes("evt=model-route-decision"));
          expect(decisions).toHaveLength(2);
          for (const line of decisions) {
            expect(line).toContain(`session=${sessionKey}`);
            expect(line).toContain("agent=main");
            expect(line).toContain("path=turn");
            expect(line).toMatch(/ run=\S+/);
          }
          expect(decisions[0]).toContain("model=openai/gpt-4.1-mini");
          expect(decisions[0]).toContain("by=pin");
          expect(decisions[0]).toContain("pinBy=you");
          expect(decisions[1]).toContain("model=anthropic/claude-haiku-4-5-20251001");
          expect(decisions[1]).toContain("by=voice-route");
          expect(decisions[1]).toContain("rule=voice-calls");
        });
      } finally {
        decisionLogTesting.setBaseForTest(undefined);
      }
    });

    it("logs the stored pin a turn moved off a superseded model as pinFrom, beside the model that ran", async () => {
      const { curatedSuccessor } = await import("../catalog/curated-models.js");
      const successor = curatedSuccessor("anthropic", "claude-opus-5")!;
      const lines: string[] = [];
      const push = (line: string) => lines.push(line);
      decisionLogTesting.setBaseForTest({ info: push, warn: push, error: push });
      try {
        await withTempHome(async (home) => {
          const store = path.join(home, "sessions.json");
          const sessionKey = "agent:main:main:superseded-pin";
          writeSessionStoreSeed(store, {
            [sessionKey]: {
              sessionId: "session-superseded-pin",
              updatedAt: Date.now(),
              providerOverride: "anthropic",
              modelOverride: "claude-opus-5",
            },
          });
          seedRoutingDefaultChain(["anthropic/claude-test-sonnet"]);
          mockConfig(home, store, {
            models: { [`anthropic/${successor}`]: {}, "anthropic/claude-test-sonnet": {} },
          });
          vi.mocked(loadModelCatalog).mockResolvedValue([
            { id: successor, name: "Opus", provider: "anthropic" },
            { id: "claude-test-sonnet", name: "Sonnet", provider: "anthropic" },
          ]);

          await agentCommand({ message: "a chat turn", sessionKey }, runtime);
          await agentCommand({ message: "the next turn", sessionKey }, runtime);

          const decisions = lines.filter((line) => line.includes("evt=model-route-decision"));
          expect(decisions).toHaveLength(2);
          expect(decisions[0]).toContain(`model=anthropic/${successor}`);
          expect(decisions[0]).toContain("by=pin");
          expect(decisions[0]).toContain("pinFrom=anthropic/claude-opus-5");
          // The pin moved on the first turn, so the next one has nothing to name.
          expect(decisions[1]).toContain(`model=anthropic/${successor}`);
          expect(decisions[1]).not.toContain("pinFrom=");
        });
      } finally {
        decisionLogTesting.setBaseForTest(undefined);
      }
    });

    it("has no pinFrom when the caller names the model, even though the turn moved the pin", async () => {
      const { curatedSuccessor } = await import("../catalog/curated-models.js");
      const successor = curatedSuccessor("anthropic", "claude-opus-5")!;
      const lines: string[] = [];
      const push = (line: string) => lines.push(line);
      decisionLogTesting.setBaseForTest({ info: push, warn: push, error: push });
      try {
        await withTempHome(async (home) => {
          const store = path.join(home, "sessions.json");
          const sessionKey = "agent:main:main:superseded-pin-caller";
          writeSessionStoreSeed(store, {
            [sessionKey]: {
              sessionId: "session-superseded-pin-caller",
              updatedAt: Date.now(),
              providerOverride: "anthropic",
              modelOverride: "claude-opus-5",
            },
          });
          seedRoutingDefaultChain(["anthropic/claude-test-sonnet"]);
          mockConfig(home, store, {
            models: { [`anthropic/${successor}`]: {}, "anthropic/claude-test-sonnet": {} },
          });
          vi.mocked(loadModelCatalog).mockResolvedValue([
            { id: successor, name: "Opus", provider: "anthropic" },
            { id: "claude-test-sonnet", name: "Sonnet", provider: "anthropic" },
          ]);

          await agentCommandFromIngress(
            {
              message: "a caller-named turn",
              sessionKey,
              senderIsOwner: true,
              allowModelOverride: true,
              provider: "anthropic",
              model: "claude-test-sonnet",
            },
            runtime,
          );

          const decisions = lines.filter((line) => line.includes("evt=model-route-decision"));
          expect(decisions).toHaveLength(1);
          expect(decisions[0]).toContain("by=caller");
          expect(decisions[0]).not.toContain("pinFrom=");
        });
      } finally {
        decisionLogTesting.setBaseForTest(undefined);
      }
    });

    it("temporarily routes a voice turn while preserving the chat model", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:voice:voice-route";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-voice-route",
            updatedAt: Date.now(),
            providerOverride: "openai",
            modelOverride: "gpt-4.1-mini",
          },
        });

        seedRoutingDefaultChain(["anthropic/claude-test-sonnet"]);
        writeRoutingTable({
          rules: [
            {
              id: "voice-calls",
              when: [{ provider: "surface", value: "voice" }],
              use: { models: ["anthropic/claude-haiku-4-5-20251001"] },
            },
          ],
          default: { models: ["anthropic/claude-test-sonnet"] },
        });
        mockConfig(home, store, {
          models: {
            "anthropic/claude-haiku-4-5-20251001": {},
            "anthropic/claude-test-sonnet": {},
            "openai/gpt-4.1-mini": {},
          },
        });
        vi.mocked(loadModelCatalog).mockResolvedValue([
          {
            id: "claude-haiku-4-5-20251001",
            name: "Haiku",
            provider: "anthropic",
          },
          { id: "claude-test-sonnet", name: "Sonnet", provider: "anthropic" },
          { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
        ]);

        beginVoiceRoutingSession({ sessionKey, instanceId: "call-1" });
        await agentCommand(
          {
            message: "voice turn",
            sessionKey,
            runContext: { routing: { surface: "voice", voiceMode: true } },
          },
          runtime,
        );
        expectLastRunProviderModel("anthropic", "claude-haiku-4-5-20251001");

        let saved = readSessionStore<{
          providerOverride?: string;
          modelOverride?: string;
        }>(store)[sessionKey];
        expect(saved).toMatchObject({
          providerOverride: "openai",
          modelOverride: "gpt-4.1-mini",
        });

        noteVoiceRoutingModelSelection(sessionKey);
        await agentCommand(
          {
            message: "voice turn after model selection",
            sessionKey,
            runContext: { routing: { surface: "voice", voiceMode: true } },
          },
          runtime,
        );
        expectLastRunProviderModel("openai", "gpt-4.1-mini");

        // A reconnect is the same generation and must not restore the voice
        // route over the operator's mid-call selection.
        beginVoiceRoutingSession({ sessionKey, instanceId: "call-1" });
        await agentCommand(
          {
            message: "voice turn after reconnect",
            sessionKey,
            runContext: { routing: { surface: "voice", voiceMode: true } },
          },
          runtime,
        );
        expectLastRunProviderModel("openai", "gpt-4.1-mini");

        // A genuine later call starts with automatic voice routing again.
        beginVoiceRoutingSession({ sessionKey, instanceId: "call-2" });
        await agentCommand(
          {
            message: "voice turn in a new call",
            sessionKey,
            runContext: { routing: { surface: "voice", voiceMode: true } },
          },
          runtime,
        );
        expectLastRunProviderModel("anthropic", "claude-haiku-4-5-20251001");

        await agentCommand({ message: "chat turn", sessionKey }, runtime);
        expectLastRunProviderModel("openai", "gpt-4.1-mini");

        // A broad agent rule is not a voice route. The sticky chat selection
        // still wins even though the request happens to be a voice turn.
        writeRoutingTable({
          rules: [
            {
              id: "main-agent",
              when: [{ provider: "agent", value: "main" }],
              use: { models: ["anthropic/claude-haiku-4-5-20251001"] },
            },
          ],
          default: { models: ["anthropic/claude-test-sonnet"] },
        });
        await agentCommand(
          {
            message: "voice turn on a generic route",
            sessionKey,
            runContext: { routing: { surface: "voice", voiceMode: true } },
          },
          runtime,
        );
        expectLastRunProviderModel("openai", "gpt-4.1-mini");

        saved = readSessionStore<{
          providerOverride?: string;
          modelOverride?: string;
        }>(store)[sessionKey];
        expect(saved).toMatchObject({
          providerOverride: "openai",
          modelOverride: "gpt-4.1-mini",
        });
      });
    });

    it("honors a manual model switch after a call ends on a voice-scoped key", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:voice:manual-switch";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-voice-manual-switch",
            updatedAt: Date.now(),
            providerOverride: "openai",
            modelOverride: "gpt-4.1-mini",
          },
        });

        seedRoutingDefaultChain(["anthropic/claude-test-sonnet"]);
        writeRoutingTable({
          rules: [
            {
              id: "voice-calls",
              when: [{ provider: "surface", value: "voice" }],
              use: { models: ["anthropic/claude-haiku-4-5-20251001"] },
            },
          ],
          default: { models: ["anthropic/claude-test-sonnet"] },
        });
        mockConfig(home, store, {
          models: {
            "anthropic/claude-haiku-4-5-20251001": {},
            "anthropic/claude-test-opus-d": {},
            "anthropic/claude-test-sonnet": {},
            "openai/gpt-4.1-mini": {},
          },
        });
        vi.mocked(loadModelCatalog).mockResolvedValue([
          {
            id: "claude-haiku-4-5-20251001",
            name: "Haiku",
            provider: "anthropic",
          },
          { id: "claude-test-opus-d", name: "Opus", provider: "anthropic" },
          { id: "claude-test-sonnet", name: "Sonnet", provider: "anthropic" },
          { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
        ]);

        await agentCommand(
          {
            message: "live voice turn",
            sessionKey,
            runContext: { routing: { surface: "voice", voiceMode: true } },
          },
          runtime,
        );
        expectLastRunProviderModel("anthropic", "claude-haiku-4-5-20251001");

        await mutateSessionStoreEntry({
          storePath: store,
          sessionKey,
          mutate: (entry) =>
            entry
              ? {
                  ...entry,
                  updatedAt: Date.now(),
                  providerOverride: "anthropic",
                  modelOverride: "claude-test-opus-d",
                }
              : undefined,
        });

        await agentCommand({ message: "post-call chat turn", sessionKey }, runtime);
        expectLastRunProviderModel("anthropic", "claude-test-opus-d");
      });
    });

    it("does not promote a voice-route fallback into the chat selection", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:aa:voice-fallback";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-voice-fallback",
            updatedAt: Date.now(),
            providerOverride: "openai",
            modelOverride: "gpt-4.1-mini",
          },
        });

        seedRoutingDefaultChain(["anthropic/claude-test-sonnet"]);
        writeRoutingTable({
          rules: [
            {
              id: "voice-calls",
              when: [{ provider: "voice", value: "on" }],
              use: {
                models: ["anthropic/claude-haiku-4-5-20251001", "anthropic/claude-test-sonnet"],
              },
            },
          ],
          default: { models: ["openai/gpt-4.1-mini"] },
        });
        mockConfig(home, store, {
          models: {
            "anthropic/claude-haiku-4-5-20251001": {},
            "anthropic/claude-test-sonnet": {},
            "openai/gpt-4.1-mini": {},
          },
        });
        vi.mocked(loadModelCatalog).mockResolvedValue([
          {
            id: "claude-haiku-4-5-20251001",
            name: "Haiku",
            provider: "anthropic",
          },
          { id: "claude-test-sonnet", name: "Sonnet", provider: "anthropic" },
          { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
        ]);
        vi.mocked(runEmbeddedPiAgent)
          .mockRejectedValueOnce(Object.assign(new Error("rate limited"), { status: 429 }))
          .mockResolvedValueOnce({
            payloads: [{ text: "ok" }],
            meta: {
              durationMs: 5,
              agentMeta: {
                sessionId: "session-voice-fallback",
                provider: "anthropic",
                model: "claude-test-sonnet",
              },
            },
          });

        await agentCommand(
          {
            message: "voice fallback turn",
            sessionKey,
            runContext: { routing: { surface: "voice", voiceMode: true } },
          },
          runtime,
        );

        const attempts = vi.mocked(runEmbeddedPiAgent).mock.calls.map((call) => ({
          provider: call[0]?.provider,
          model: call[0]?.model,
        }));
        expect(attempts).toEqual([
          { provider: "anthropic", model: "claude-haiku-4-5-20251001" },
          { provider: "anthropic", model: "claude-test-sonnet" },
        ]);
        expect(readSessionStore(store)[sessionKey]).toMatchObject({
          providerOverride: "openai",
          modelOverride: "gpt-4.1-mini",
        });
      });
    });
  });

  it("uses the Model Router fallback list for session model overrides", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      writeSessionStoreSeed(store, {
        "agent:main:subagent:test": {
          sessionId: "session-subagent",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-test-opus-d",
        },
      });

      seedRoutingDefaultChain(["openai/gpt-4.1-mini", "openai/gpt-5.2"]);
      mockConfig(home, store, {
        models: {
          "anthropic/claude-test-opus-d": {},
          "openai/gpt-4.1-mini": {},
          "openai/gpt-5.2": {},
        },
      });

      vi.mocked(loadModelCatalog).mockResolvedValueOnce([
        { id: "claude-test-opus-d", name: "Opus", provider: "anthropic" },
        { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
        { id: "gpt-5.2", name: "GPT-5.2", provider: "openai" },
      ]);
      vi.mocked(runEmbeddedPiAgent)
        .mockRejectedValueOnce(Object.assign(new Error("rate limited"), { status: 429 }))
        .mockResolvedValueOnce({
          payloads: [{ text: "ok" }],
          meta: {
            durationMs: 5,
            agentMeta: {
              sessionId: "session-subagent",
              provider: "openai",
              model: "gpt-5.2",
            },
          },
        });

      await agentCommand(
        {
          message: "hi",
          sessionKey: "agent:main:subagent:test",
        },
        runtime,
      );

      const attempts = vi.mocked(runEmbeddedPiAgent).mock.calls.map((call) => ({
        provider: call[0]?.provider,
        model: call[0]?.model,
      }));
      expect(attempts).toEqual([
        { provider: "anthropic", model: "claude-test-opus-d" },
        { provider: "openai", model: "gpt-5.2" },
      ]);
    });
  });

  // Regression for the 2026-07-10 duplicated user turn (runId c872180e...):
  // a post-prompt failure has already persisted the user's task. The fallback
  // must continue that turn after adding its typed system entry, not send a
  // synthetic user prompt. A pre-prompt failure still starts the original task.
  describe("fallback continuation", () => {
    afterEach(() => {
      resetModelFallbackFixture();
    });

    async function runFallbackRetry(params: {
      firstError: unknown;
      firstTurnPersisted: boolean;
      chain?: string[];
      /** Models the operator ignored (flagged after the chain is seeded). */
      ignore?: string[];
    }) {
      return withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        // Chains live in the Model Router's routing store; seed a hermetic
        // throwaway routing.db (the machine's real ~/.1p/routing.db must
        // not leak into this test).
        const chain = params.chain ?? ["xai/grok-4.5", "openai/gpt-5.2"];
        seedRoutingDefaultChain(chain);
        for (const modelKey of params.ignore ?? []) {
          flagModelUnavailable({
            modelKey,
            reason: "operator_ignored",
            catalogSignature: "",
          });
        }
        mockConfig(home, store, {
          models: Object.fromEntries(chain.map((model) => [model, {}])),
        });
        // mockReset drops once-queues a failing earlier test may have left
        // behind (clearAllMocks in beforeEach does not).
        vi.mocked(runEmbeddedPiAgent).mockReset();
        const lifecycle: Array<Record<string, unknown>> = [];
        const stop = onAgentEvent((evt) => {
          if (evt.stream === "lifecycle") {
            lifecycle.push(evt.data);
          }
        });
        vi.mocked(runEmbeddedPiAgent)
          .mockImplementationOnce(async (runParams) => {
            if (params.firstTurnPersisted) {
              runParams.onTurnPersisted?.();
            }
            throw params.firstError;
          })
          .mockImplementationOnce(async (runParams) => {
            const data = { phase: "end" };
            runParams.onAgentEvent?.({ stream: "lifecycle", data });
            emitAgentEvent({
              runId: runParams.runId,
              stream: "lifecycle",
              data,
            });
            return {
              payloads: [{ text: "ok" }],
              meta: {
                durationMs: 5,
                agentMeta: {
                  sessionId: "session-swap",
                  provider: "openai",
                  model: "gpt-5.2",
                },
              },
            };
          });
        try {
          await agentCommand(
            {
              message: "original task",
              sessionKey: "agent:main:subagent:retry-swap",
            },
            runtime,
          );
        } finally {
          stop();
        }
        return {
          calls: vi.mocked(runEmbeddedPiAgent).mock.calls.map((call) => call[0]),
          lifecycle,
          // The session entry after the run: promotion writes the stored
          // selection here; a transient fallback must leave it untouched.
          saved: readSessionStore<{
            providerOverride?: string;
            modelOverride?: string;
          }>(store)["agent:main:subagent:retry-swap"],
        };
      });
    }

    it("tells the whole turn: the model you ignored, the provider that was overloaded, the one that served (operator, 2026-08-20)", async () => {
      // The operator's drill on mai, verbatim want: "we tried 4 providers, and
      // they all failed, here they are". The compile skip (ignored grok) must
      // lead the runtime walk's own failure in the trace and the why.
      const { calls } = await runFallbackRetry({
        firstError: new FailoverError("503 overloaded", {
          reason: "overloaded",
          status: 503,
        }),
        firstTurnPersisted: false,
        chain: ["xai/grok-4.6", "openai-codex/gpt-5.6-terra", "moonshot/kimi-k3"],
        ignore: ["xai/grok-4.6"],
      });
      expect(calls).toHaveLength(2);
      // The ignore itself is not news on a default selection (ruling 25).
      expect(calls[0]?.preDispatchFallbackTransition).toBeUndefined();
      expect(calls[1]?.fallbackTransition).toMatchObject({
        fromProvider: "openai-codex",
        fromModel: "gpt-5.6-terra",
        toProvider: "moonshot",
        toModel: "kimi-k3",
        trace: [
          {
            ref: "xai/grok-4.6",
            outcome: "skipped",
            reason: "operator_ignored",
          },
          {
            ref: "openai-codex/gpt-5.6-terra",
            outcome: "failed",
            reason: "overloaded",
          },
          { ref: "moonshot/kimi-k3", outcome: "served" },
        ],
        // The requested primary's failure leads the WHY; the operator's own
        // ignore is an incidental skip and does not drive the remedy.
        why:
          "Why: openai-codex/gpt-5.6-terra: provider overloaded; xai/grok-4.6: ignored by you. " +
          "To: xai/grok-4.6 → openai-codex/gpt-5.6-terra → moonshot/kimi-k3 (serving). What you can do: wait for it to recover, or pick another model.",
      });
    });

    it("does not promote a TRANSIENT fallback into the chat's selection: the next turn follows the chain again (operator, 2026-08-20)", async () => {
      // "follow unless picked" -- a fallback is not a pick. Overloaded on the
      // primary served this turn from the fallback and wrote NO selection.
      const { lifecycle, saved } = await runFallbackRetry({
        firstError: new FailoverError("503 overloaded", {
          reason: "overloaded",
          status: 503,
        }),
        firstTurnPersisted: false,
      });
      expect(saved?.modelOverride).toBeUndefined();
      expect(saved?.providerOverride).toBeUndefined();
      expect(lifecycle).toContainEqual(
        expect.objectContaining({
          phase: "fallback",
          selectedProvider: "xai",
          selectedModel: "grok-4.5",
          activeProvider: "openai",
          activeModel: "gpt-5.2",
          promoted: false,
        }),
      );
    });

    it("still promotes a DURABLE failure so a dead primary is not re-tried every send", async () => {
      const { lifecycle, saved } = await runFallbackRetry({
        firstError: new FailoverError("401 invalid token", {
          reason: "auth",
          provider: "xai",
          status: 401,
        }),
        firstTurnPersisted: false,
      });
      expect(saved?.providerOverride).toBe("openai");
      expect(saved?.modelOverride).toBe("gpt-5.2");
      expect(lifecycle).toContainEqual(expect.objectContaining({ phase: "fallback", promoted: true }));
    });

    it("continues the failed turn after a post-prompt failover", async () => {
      const { calls, lifecycle } = await runFallbackRetry({
        // Provider-surfaced failure AFTER session.prompt persisted the turn --
        // the exact live shape (xAI 403 region gate classified model_not_found,
        // no resolution-time code stamp).
        firstError: new FailoverError('403 "The model grok-4.5 is not available in your region."', {
          reason: "model_not_found",
          status: 403,
        }),
        firstTurnPersisted: true,
      });
      expect(calls).toHaveLength(2);
      expect(calls[0]?.prompt).toBe("original task");
      expect(calls[0]?.isFallbackRetry).toBe(false);
      expect(calls[0]?.resumeFailedTurn).toBe(false);
      expect(calls[1]?.prompt).toBe("original task");
      expect(calls[1]?.isFallbackRetry).toBe(true);
      expect(calls[1]?.resumeFailedTurn).toBe(true);
      expect(calls[1]?.fallbackTransition).toMatchObject({
        fromProvider: "xai",
        fromModel: "grok-4.5",
        toProvider: "openai",
        toModel: "gpt-5.2",
        reason: "The model grok-4.5 is not available in your region",
        // The explainer rides the runtime hop too.
        trace: [
          { ref: "xai/grok-4.5", outcome: "failed", reason: "model_not_found" },
          { ref: "openai/gpt-5.2", outcome: "served" },
        ],
        why:
          "Why: xai/grok-4.5: model not found. To: xai/grok-4.5 → openai/gpt-5.2 (serving). " +
          "What you can do: fix or replace the routing entry, or pick another model.",
        attempt: 1,
      });
      expect(lifecycle).toContainEqual(
        expect.objectContaining({
          phase: "fallback",
          selectedProvider: "xai",
          selectedModel: "grok-4.5",
          activeProvider: "openai",
          activeModel: "gpt-5.2",
        }),
      );
    });

    it("keeps the original prompt when Codex OAuth fails before session.prompt", async () => {
      const { calls } = await runFallbackRetry({
        firstError: new FailoverError("OAuth token refresh failed for openai-codex: refresh_token_reused", {
          reason: "auth",
          provider: "openai-codex",
          profileId: "openai-codex:default",
          status: 401,
        }),
        firstTurnPersisted: false,
        chain: ["openai-codex/gpt-5.6-terra", "openai/gpt-5.2"],
      });
      expect(calls).toHaveLength(2);
      expect(calls[0]?.prompt).toBe("original task");
      expect(calls[1]?.prompt).toBe("original task");
      expect(calls[1]?.isFallbackRetry).toBe(true);
      expect(calls[1]?.resumeFailedTurn).toBe(false);
      expect(calls[1]?.fallbackTransition).toMatchObject({
        fromProvider: "openai-codex",
        fromModel: "gpt-5.6-terra",
        toProvider: "openai",
        toModel: "gpt-5.2",
        reason: "OAuth token refresh failed for openai-codex: refresh_token_reused",
        trace: [
          {
            ref: "openai-codex/gpt-5.6-terra",
            outcome: "failed",
            reason: "auth",
          },
          { ref: "openai/gpt-5.2", outcome: "served" },
        ],
        why:
          "Why: openai-codex/gpt-5.6-terra: signed out on every usable account, needs reconnecting. To: openai-codex/gpt-5.6-terra → openai/gpt-5.2 (serving). " +
          "What you can do: reconnect the account under Admin → Accounts & Pools, or pick another model.",
        attempt: 1,
      });
    });

    it("starts after a pre-prompt failure, then resumes after a later persisted failure", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const chain = ["openai-codex/gpt-5.6-terra", "xai/grok-4.5", "openai/gpt-5.2"];
        seedRoutingDefaultChain(chain);
        mockConfig(home, store, {
          models: Object.fromEntries(chain.map((model) => [model, {}])),
        });
        vi.mocked(runEmbeddedPiAgent).mockReset();
        vi.mocked(runEmbeddedPiAgent)
          .mockRejectedValueOnce(
            new FailoverError("OAuth refresh failed", {
              reason: "auth",
              provider: "openai-codex",
            }) as never,
          )
          .mockImplementationOnce(async (runParams) => {
            runParams.onTurnPersisted?.();
            throw new FailoverError("provider failed after prompt", {
              reason: "overloaded",
              provider: "xai",
            });
          })
          .mockResolvedValueOnce({
            payloads: [{ text: "ok" }],
            meta: {
              durationMs: 5,
              agentMeta: {
                sessionId: "session-three",
                provider: "openai",
                model: "gpt-5.2",
              },
            },
          });

        await agentCommand(
          {
            message: "original task",
            sessionKey: "agent:main:subagent:retry-three",
          },
          runtime,
        );
        const calls = vi.mocked(runEmbeddedPiAgent).mock.calls.map((call) => call[0]);
        expect(calls.map((call) => call.resumeFailedTurn)).toEqual([false, false, true]);
        expect(calls.map((call) => call.prompt)).toEqual(["original task", "original task", "original task"]);
        const requestContexts = calls.map((call) => call.inboundSystemContext);
        expect(requestContexts[0]).toMatch(/^\[system\] time: .+ UTC \[\/system\]$/);
        expect(new Set(requestContexts).size).toBe(1);
      });
    });
  });

  it("keeps stored session model override when models allowlist is empty", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      writeSessionStoreSeed(store, {
        "agent:main:subagent:allow-any": {
          sessionId: "session-allow-any",
          updatedAt: Date.now(),
          providerOverride: "openai",
          modelOverride: "gpt-custom-foo",
        },
      });

      mockConfig(home, store, {
        model: { primary: "anthropic/claude-test-opus-d" },
        models: {},
      });

      vi.mocked(loadModelCatalog).mockResolvedValueOnce([
        { id: "claude-test-opus-d", name: "Opus", provider: "anthropic" },
      ]);

      await runAgentWithSessionKey("agent:main:subagent:allow-any");

      const callArgs = vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
      expect(callArgs?.provider).toBe("openai");
      expect(callArgs?.model).toBe("gpt-custom-foo");

      const saved = loadSessionStore(store, "test") as unknown as Record<
        string,
        { providerOverride?: string; modelOverride?: string }
      >;
      expect(saved["agent:main:subagent:allow-any"]?.providerOverride).toBe("openai");
      expect(saved["agent:main:subagent:allow-any"]?.modelOverride).toBe("gpt-custom-foo");
    });
  });

  it("keeps a stored catalogue model override when config carries a different model entry", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      writeSessionStoreSeed(store, {
        "agent:main:subagent:catalog-override": {
          sessionId: "session-catalog-override",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-test-opus-d",
        },
      });

      seedRoutingDefaultChain(["openai/gpt-4.1-mini"]);
      mockConfig(home, store, {
        models: {
          "openai/gpt-4.1-mini": {},
        },
      });

      vi.mocked(loadModelCatalog).mockResolvedValueOnce([
        { id: "claude-test-opus-d", name: "Opus", provider: "anthropic" },
        { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
      ]);

      await runAgentWithSessionKey("agent:main:subagent:catalog-override");

      expectLastRunProviderModel("anthropic", "claude-test-opus-d");
      expect(getLastEmbeddedCall()?.preDispatchFallbackTransition).toBeUndefined();

      const saved = loadSessionStore(store, "test") as unknown as Record<
        string,
        { providerOverride?: string; modelOverride?: string }
      >;
      expect(saved["agent:main:subagent:catalog-override"]?.providerOverride).toBe("anthropic");
      expect(saved["agent:main:subagent:catalog-override"]?.modelOverride).toBe("claude-test-opus-d");
    });
  });

  it("runs a chat pinned to Player One AI on the default while no plan holds it, says so once, and keeps the pin", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const key = "agent:main:subagent:player-one-ai-pin";
      writeSessionStoreSeed(store, {
        [key]: {
          sessionId: "session-player-one-ai-pin",
          updatedAt: Date.now(),
          providerOverride: "player-one-trial",
          modelOverride: "player-one-ai",
        },
      });
      const pinOf = () => {
        const saved = readSessionStore<{ providerOverride?: string; modelOverride?: string }>(store)[key];
        return JSON.stringify([saved?.providerOverride, saved?.modelOverride]);
      };
      const pinned = pinOf();
      seedRoutingDefaultChain(["openai/gpt-4.1-mini"]);
      mockConfig(home, store, {
        models: { "openai/gpt-4.1-mini": {}, "player-one-trial/player-one-ai": {} },
      });

      // No plan holds a model: the catalogue in hand has no Player One AI.
      vi.mocked(loadModelCatalog).mockResolvedValueOnce([
        { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
      ]);
      await runAgentWithSessionKey(key);
      expectLastRunProviderModel("openai", "gpt-4.1-mini");
      expect(getLastEmbeddedCall()?.preDispatchFallbackTransition).toMatchObject({
        fromProvider: "player-one-trial",
        fromModel: "player-one-ai",
        toProvider: "openai",
        toModel: "gpt-4.1-mini",
        reason: "Player One AI is no longer on this install",
        detail: "Player One AI is no longer on this install, so this chat now uses openai/gpt-4.1-mini",
      });
      expect(getLastEmbeddedCall()?.preDispatchFallbackTransition?.why).toContain(
        "The chat stays pinned to player-one-trial/player-one-ai",
      );
      expect(pinOf()).toBe(pinned);

      // A plan brings it back: the same pin serves on it again.
      applyPlayerOnePlanModel({
        planId: "trial",
        displayName: "Player One AI",
        model: { ref: "anthropic/claude-haiku-5-5", tools: [] },
      });
      try {
        vi.mocked(loadModelCatalog).mockResolvedValueOnce([
          { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
          { id: "player-one-ai", name: "Player One AI", provider: "player-one-trial" },
        ]);
        await runAgentWithSessionKey(key);
        expectLastRunProviderModel("player-one-trial", "player-one-ai");
        expect(getLastEmbeddedCall()?.preDispatchFallbackTransition).toBeUndefined();
        expect(pinOf()).toBe(pinned);
      } finally {
        applyPlayerOnePlanModel(undefined);
      }
    });
  });

  async function runGonePlayerOnePinWithAccountPlace(
    accountPlace: "not_routable" | "routable",
    verify: (params: { store: string; key: string; callsBefore: number; error: unknown }) => void,
  ): Promise<void> {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const key = `agent:main:subagent:player-one-ai-${accountPlace}`;
      writeSessionStoreSeed(store, {
        [key]: {
          sessionId: `session-player-one-ai-${accountPlace}`,
          updatedAt: Date.now(),
          providerOverride: "player-one-trial",
          modelOverride: "player-one-ai",
        },
      });
      const cfg = mockConfig(home, store, {
        models: { "anthropic/claude-haiku-5-5": {} },
      });
      const accountId = "anthropic:work";
      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [accountId]: { type: "api_key", provider: "anthropic", key: "gone-plan-key" }, // secret-scan-ok: inert fixture
        },
        accountPlace: { [accountId]: accountPlace },
        arcUse: { [accountId]: { allowed: true, by: "operator", at: "2026-12-30T10:00:00Z" } },
      };
      applyPlayerOnePlanModel(undefined);
      setProvidersDbPathForTests(path.join(home, "gone-plan-providers.db"));
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      seedRoutingDefaultChain([]);
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: [accountId],
        strategy: { kind: "inherit" },
      });
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
      flushRouterCaches();
      routerModule._routerInternals.primedCatalogForTests = {
        known: new Set(["anthropic/claude-haiku-5-5"]),
        capabilities: new Map(),
        contextWindows: new Map(),
        inputs: new Map(),
        firstModelByProvider: new Map([["anthropic", "claude-haiku-5-5"]]),
        signature: "gone-plan-account-place-fixture",
      };
      try {
        vi.mocked(loadModelCatalog).mockResolvedValueOnce([
          { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", provider: "anthropic" },
        ]);
        const callsBefore = vi.mocked(runEmbeddedPiAgent).mock.calls.length;
        const error = await agentCommand({ message: "hello", sessionKey: key }, runtime).then(
          () => undefined,
          (err: unknown) => err,
        );
        verify({ store, key, callsBefore, error });
      } finally {
        vi.mocked(authProfilesModule.ensureAuthProfileStore).mockImplementation(() => ({ version: 1, profiles: {} }));
        routerModule._routerInternals.primedCatalogForTests = null;
        setProvidersDbPathForTests(null);
        flushRouterCaches();
      }
    });
  }

  it("refuses before dispatch and keeps the pin when Player One AI is gone and the only account is only when picked", async () => {
    await runGonePlayerOnePinWithAccountPlace("not_routable", ({ store, key, callsBefore, error }) => {
      expect(error).toBeInstanceOf(ModelFallbackFailureError);
      const failure = error as ModelFallbackFailureError;
      expect(failure.attempts).toEqual([]);
      expect(failure.presentation.title).toBe(NO_ROUTABLE_MODEL_TITLE);
      expect(failure.presentation.noAnswer?.cause).toEqual({ reason: "all_only_when_picked" });
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls.length).toBe(callsBefore);
      const saved = readSessionStore<{ providerOverride?: string; modelOverride?: string }>(store)[key];
      expect(saved?.providerOverride).toBe("player-one-trial");
      expect(saved?.modelOverride).toBe("player-one-ai");
    });
  });

  it("answers on the connected account and keeps the pin when Player One AI is gone and the account is on for Chat", async () => {
    await runGonePlayerOnePinWithAccountPlace("routable", ({ store, key, callsBefore, error }) => {
      expect(error).toBeUndefined();
      expect(vi.mocked(runEmbeddedPiAgent).mock.calls.length).toBe(callsBefore + 1);
      expectLastRunProviderModel("anthropic", "claude-haiku-5-5");
      expect(getLastEmbeddedCall()?.preDispatchFallbackTransition).toMatchObject({
        fromProvider: "player-one-trial",
        fromModel: "player-one-ai",
        toProvider: "anthropic",
        toModel: "claude-haiku-5-5",
        reason: "Player One AI is no longer on this install",
      });
      const saved = readSessionStore<{ providerOverride?: string; modelOverride?: string }>(store)[key];
      expect(saved?.providerOverride).toBe("player-one-trial");
      expect(saved?.modelOverride).toBe("player-one-ai");
    });
  });

  it("persists cleared model and auth override fields when a stored model leaves the catalogue", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      writeSessionStoreSeed(store, {
        "agent:main:subagent:clear-overrides": {
          sessionId: "session-clear-overrides",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-retired",
          authProfileOverride: "profile-legacy",
          authProfileOverrideSource: "user",
          authProfileOverrideCompactionCount: 2,
          fallbackNoticeSelectedModel: "anthropic/claude-retired",
          fallbackNoticeActiveModel: "openai/gpt-4.1-mini",
          fallbackNoticeReason: "fallback",
          poolFenceNoticeSentKey: '["anthropic/claude-retired","openai/gpt-4.1-mini","No account."]',
        },
      });

      seedRoutingDefaultChain(["openai/gpt-4.1-mini"]);
      mockConfig(home, store, {
        models: {
          "openai/gpt-4.1-mini": {},
        },
      });

      vi.mocked(loadModelCatalog).mockResolvedValueOnce([
        { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
      ]);

      await runAgentWithSessionKey("agent:main:subagent:clear-overrides");

      expectLastRunProviderModel("openai", "gpt-4.1-mini");
      expect(getLastEmbeddedCall()?.preDispatchFallbackTransition).toMatchObject({
        fromProvider: "anthropic",
        fromModel: "claude-retired",
        toProvider: "openai",
        toModel: "gpt-4.1-mini",
        reason: "Not in the model catalogue",
        // A cleared pin says so in its explainer (it can never serve here).
        trace: [
          {
            ref: "anthropic/claude-retired",
            outcome: "skipped",
            reason: "not_in_catalog",
          },
          { ref: "openai/gpt-4.1-mini", outcome: "served" },
        ],
        why:
          "You pinned anthropic/claude-retired. Why: anthropic/claude-retired: not in the model catalogue. " +
          "To: anthropic/claude-retired → openai/gpt-4.1-mini (serving). The pin to anthropic/claude-retired has been cleared; the chat now follows the default. " +
          "What you can do: fix or replace the routing entry, or pick another model.",
        attempt: 1,
      });

      const saved = loadSessionStore(store, "test") as unknown as Record<
        string,
        {
          providerOverride?: string;
          modelOverride?: string;
          authProfileOverride?: string;
          authProfileOverrideSource?: string;
          authProfileOverrideCompactionCount?: number;
          fallbackNoticeSelectedModel?: string;
          fallbackNoticeActiveModel?: string;
          fallbackNoticeReason?: string;
          poolFenceNoticeSentKey?: string;
        }
      >;
      const entry = saved["agent:main:subagent:clear-overrides"];
      expect(entry?.providerOverride).toBeUndefined();
      expect(entry?.modelOverride).toBeUndefined();
      expect(entry?.authProfileOverride).toBeUndefined();
      expect(entry?.authProfileOverrideSource).toBeUndefined();
      expect(entry?.authProfileOverrideCompactionCount).toBeUndefined();
      expect(entry?.fallbackNoticeSelectedModel).toBeUndefined();
      expect(entry?.fallbackNoticeActiveModel).toBeUndefined();
      expect(entry?.fallbackNoticeReason).toBeUndefined();
      expect(entry?.poolFenceNoticeSentKey).toBeUndefined();
    });
  });

  it("records a routing primary dropped before provider dispatch", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      seedRoutingDefaultChain(["anthropic/claude-test-opus-d", "openai/gpt-4.1-mini"]);
      flagModelUnavailable({
        modelKey: "anthropic/claude-test-opus-d",
        reason: "model_not_found",
        catalogSignature: "",
      });
      mockConfig(home, store, {
        models: {
          "openai/gpt-4.1-mini": {},
        },
      });

      await runAgentWithSessionKey("agent:main:subagent:routing-primary-dropped");

      expectLastRunProviderModel("openai", "gpt-4.1-mini");
      expect(getLastEmbeddedCall()?.preDispatchFallbackTransition).toMatchObject({
        fromProvider: "anthropic",
        fromModel: "claude-test-opus-d",
        toProvider: "openai",
        toModel: "gpt-4.1-mini",
        reason: "Model not found",
        // A fault keeps the recovery framing and gains the explainer.
        trace: [
          {
            ref: "anthropic/claude-test-opus-d",
            outcome: "skipped",
            reason: "flagged_unavailable",
          },
          { ref: "openai/gpt-4.1-mini", outcome: "served" },
        ],
        why:
          "Why: anthropic/claude-test-opus-d: model not found. To: anthropic/claude-test-opus-d → openai/gpt-4.1-mini (serving). " +
          "What you can do: fix or replace the routing entry, or pick another model.",
        attempt: 1,
      });
      expect(getLastEmbeddedCall()).toMatchObject({
        isFallbackRetry: false,
        resumeFailedTurn: false,
      });
      expect(vi.mocked(runEmbeddedPiAgent)).toHaveBeenCalledTimes(1);
    });
  });

  it("applies per-run provider and model overrides without persisting them", async () => {
    await withTempHome(async (home) => {
      // Both refs must be SERVED: a curated provider's allowlist key alone no
      // longer admits a model its catalogue does not list.
      vi.mocked(loadModelCatalog).mockResolvedValue([
        { provider: "anthropic", id: "claude-test-opus-d", name: "Claude Test Opus" },
        { provider: "openai", id: "gpt-4.1-mini", name: "GPT-4.1 mini" },
      ] as never);
      const store = path.join(home, "sessions.json");
      mockConfig(home, store, {
        models: {
          "anthropic/claude-test-opus-d": {},
          "openai/gpt-4.1-mini": {},
        },
      });

      await agentCommand(
        {
          message: "use the override",
          sessionKey: "agent:main:subagent:run-override",
          provider: "openai",
          model: "gpt-4.1-mini",
        },
        runtime,
      );

      expectLastRunProviderModel("openai", "gpt-4.1-mini");

      const saved = readSessionStore<{
        providerOverride?: string;
        modelOverride?: string;
      }>(store);
      expect(saved["agent:main:subagent:run-override"]?.providerOverride).toBeUndefined();
      expect(saved["agent:main:subagent:run-override"]?.modelOverride).toBeUndefined();
    });
  });

  it("allows an authorised runtime-catalogue override outside the configured allowlist", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store, {
        models: {
          "anthropic/claude-test-opus-d": {},
        },
      });
      // A current catalogue row, read by role (a superseded id would move to
      // its successor first: see the explicit-override superseded case).
      const override = realCatalogue.recommended("openai-codex");
      vi.mocked(loadModelCatalog).mockResolvedValueOnce([
        { provider: override.provider, id: override.id, name: override.row.name },
      ]);

      await agentCommand(
        {
          message: "use the endpoint model",
          sessionKey: "agent:passthrough:openai:catalog-override",
          provider: override.provider,
          model: override.id,
          allowCatalogModelOverride: true,
          allowPassthroughSession: true,
        },
        runtime,
      );

      expectLastRunProviderModel(override.provider, override.id);
    });
  });

  it("rejects explicit override values that contain control characters", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store, {
        models: {
          "anthropic/claude-test-opus-d": {},
          "openai/gpt-4.1-mini": {},
        },
      });

      await expect(
        agentCommand(
          {
            message: "use an invalid override",
            sessionKey: "agent:main:subagent:invalid-override",
            provider: "openai\u001b[31m",
            model: "gpt-4.1-mini",
          },
          runtime,
        ),
      ).rejects.toThrow("Provider override contains invalid control characters.");
    });
  });

  it("sanitizes provider/model text in model-allowlist errors", async () => {
    const parseModelRefSpy = vi.spyOn(modelSelectionModule, "parseModelRef");
    parseModelRefSpy.mockImplementationOnce(() => ({
      provider: "anthropic\u001b[31m",
      model: "claude-haiku-4-5\u001b[32m",
    }));
    try {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        mockConfig(home, store, {
          models: {
            "openai/gpt-4.1-mini": {},
          },
        });

        await expect(
          agentCommand(
            {
              message: "use disallowed override",
              sessionKey: "agent:main:subagent:sanitized-override-error",
              model: "claude-haiku-4-5",
            },
            runtime,
          ),
        ).rejects.toThrow('Model override "anthropic/claude-haiku-4-5" is not allowed for agent "main".');
      });
    } finally {
      parseModelRefSpy.mockRestore();
    }
  });

  // #488: the provider arm of run-primary admission. All three gates consult
  // ONE helper (resolveRunPrimaryRefusal), so a switched-off provider's model
  // is refused as an explicit pick, dropped as a sticky pin, and never adopted
  // as a stored override -- and an ENABLED provider is untouched by the same
  // code path. The catalogue still lists the model (visible-but-unusable).
  describe("a switched-off provider cannot become the run primary (#488)", () => {
    const catalogue = [
      { id: "claude-test-opus-d", name: "Opus", provider: "anthropic" },
      { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
    ];

    function switchOff(home: string, provider: "openai" | "anthropic", enabled: boolean) {
      setProvidersDbPathForTests(path.join(home, "providers.db"));
      upsertProvider({ id: provider, type: provider, enabled, discovery: false }, "operator");
    }

    afterEach(() => {
      setProvidersDbPathForTests(null);
    });

    it("refuses an explicit pick with the calm operator-intent reason and the remedy", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        // allowAny configuration: the allowlist alone would admit anything.
        mockConfig(home, store, { models: {} });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue as never);
        switchOff(home, "openai", false);

        await expect(
          agentCommand(
            {
              message: "use the switched-off provider",
              sessionKey: "agent:main:subagent:provider-off-explicit",
              provider: "openai",
              model: "gpt-4.1-mini",
            },
            runtime,
          ),
        ).rejects.toThrow(
          'Provider "openai" is switched off. Re-enable it under Admin → Accounts & Pools to use "openai/gpt-4.1-mini".',
        );
        expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      });
    });

    it("drops a sticky pin on a switched-off provider and serves the default with the truthful reason", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:subagent:provider-off-sticky";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-provider-off-sticky",
            updatedAt: Date.now(),
            providerOverride: "openai",
            modelOverride: "gpt-4.1-mini",
          },
        });
        mockConfig(home, store, { models: {} });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue as never);
        switchOff(home, "openai", false);

        await agentCommand({ message: "hello", sessionKey }, runtime);

        // The default served, not the pinned model -- whichever model the
        // route resolves as default; the property under test is the drop.
        const lastRun = vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
        expect(lastRun?.provider).toBe("anthropic");
        expect(lastRun?.model).not.toBe("gpt-4.1-mini");
        expect(lastRun?.preDispatchFallbackTransition).toMatchObject({
          fromProvider: "openai",
          fromModel: "gpt-4.1-mini",
          toProvider: "anthropic",
          toModel: lastRun?.model,
          reason: "Its provider is switched off",
          // Operator intent: calm framing, and the one complete sentence canon
          // owns -- never "you've ignored" for a provider switch (ruling 25).
          cause: "operator_intent",
          detail: "You've switched off the provider of openai/gpt-4.1-mini",
          // The explainer: the real walk, and the composed why.
          trace: [
            {
              ref: "openai/gpt-4.1-mini",
              outcome: "skipped",
              reason: "provider_switched_off",
            },
            { ref: `anthropic/${lastRun?.model}`, outcome: "served" },
          ],
          why:
            `You pinned openai/gpt-4.1-mini. Why: openai/gpt-4.1-mini: provider switched off by you. ` +
            `To: openai/gpt-4.1-mini → anthropic/${lastRun?.model} (serving). The chat stays pinned to openai/gpt-4.1-mini; it serves again as soon as that changes. ` +
            `What you can do: re-enable the provider under Admin → Accounts & Pools, or pick another model.`,
        });
        // The pin SURVIVES the outage, organically (operator ruling): it is
        // never cleared by a provider-off, so the moment the provider is back
        // on the same stored pin serves again -- nothing restores or re-applies.
        const saved = readSessionStore<{
          providerOverride?: string;
          modelOverride?: string;
        }>(store)[sessionKey];
        expect(saved?.modelOverride).toBe("gpt-4.1-mini");

        // Next turn, same standing state: the warning repeats every turn until
        // the operator changes something (operator ruling, 2026-08-20).
        vi.mocked(runEmbeddedPiAgent).mockClear();
        await agentCommand({ message: "again", sessionKey }, runtime);
        const secondRun = vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
        expect(secondRun?.model).not.toBe("gpt-4.1-mini");
        expect(secondRun?.preDispatchFallbackTransition).toMatchObject({
          fromModel: "gpt-4.1-mini",
          reason: "Its provider is switched off",
        });
      });
    });

    it("goes round Auto's choice the same way, says it once, never as a pin, and keeps the choice", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:subagent:provider-off-auto";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-provider-off-auto",
            updatedAt: Date.now(),
            providerOverride: "openai",
            modelOverride: "gpt-4.1-mini",
            modelInitiatedBy: "auto",
          },
        });
        mockConfig(home, store, { models: {} });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue as never);
        switchOff(home, "openai", false);

        await agentCommand({ message: "hello", sessionKey }, runtime);
        const first = vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
        expect(first?.provider).toBe("anthropic");
        expect(first?.preDispatchFallbackTransition?.detail).toContain("You've switched off the provider");
        expect(first?.preDispatchFallbackTransition?.why).not.toContain("You pinned");

        await agentCommand({ message: "again", sessionKey }, runtime);
        const second = vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
        expect(second?.provider).toBe("anthropic");
        expect(second?.preDispatchFallbackTransition).toBeUndefined();
        const saved = readSessionStore<{ modelOverride?: string; modelInitiatedBy?: string }>(store)[sessionKey];
        expect(saved).toMatchObject({ modelOverride: "gpt-4.1-mini", modelInitiatedBy: "auto" });
      });
    });

    it("resolves the substitute's OWN effort, not the level typed alongside the refused pin", async () => {
      // tenant-1a2b3c4e 0.3.238, shakedown item 12: a chat pinned to xai/grok-4.6
      // with `low` set in the same sessions.patch -- xai not connected on that
      // tenant -- was substituted BEFORE the run and served
      // anthropic/claude-test-opus at low, while the sibling chat pinned to Opus 5
      // with no level ran Opus 5's own default. The pre-dispatch substitution
      // has to answer exactly as the mid-run walk does: the chat's level
      // belongs to the model it was typed against, so the model that actually
      // serves resolves its own.
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const pinnedKey = "agent:main:subagent:provider-off-effort-pinned";
        const siblingKey = "agent:main:subagent:provider-off-effort-sibling";
        writeSessionStoreSeed(store, {
          [pinnedKey]: {
            sessionId: "session-provider-off-effort-pinned",
            updatedAt: Date.now(),
            providerOverride: "openai",
            modelOverride: "gpt-4.1-mini",
            // Typed into the same patch that set the pin.
            thinkingLevel: "low",
          },
          [siblingKey]: {
            sessionId: "session-provider-off-effort-sibling",
            updatedAt: Date.now(),
          },
        });
        mockConfig(home, store, { models: {} });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue as never);
        switchOff(home, "openai", false);

        await agentCommand({ message: "hello", sessionKey: pinnedKey }, runtime);
        const substituted = vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
        expect(substituted?.provider).toBe("anthropic");
        expect(substituted?.thinkLevel).not.toBe("low");

        // The truthful property: the substitute runs at the level it would
        // have run at had nothing been pinned at all.
        vi.mocked(runEmbeddedPiAgent).mockClear();
        await agentCommand({ message: "hello", sessionKey: siblingKey }, runtime);
        const sibling = vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
        expect(substituted?.thinkLevel).toBe(sibling?.thinkLevel);

        // And the pin's own level is untouched on disk: the chat keeps it for
        // the day its provider comes back.
        const saved = readSessionStore<{ thinkingLevel?: string }>(store)[pinnedKey];
        expect(saved?.thinkingLevel).toBe("low");
      });
    });

    it("leaves an ENABLED provider's explicit pick untouched through the same gate", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        mockConfig(home, store, { models: {} });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue as never);
        switchOff(home, "openai", true);

        await agentCommand(
          {
            message: "use the enabled provider",
            sessionKey: "agent:main:subagent:provider-on-explicit",
            provider: "openai",
            model: "gpt-4.1-mini",
          },
          runtime,
        );

        expectLastRunProviderModel("openai", "gpt-4.1-mini");
      });
    });
  });

  describe("an ignored model is routed around, and that is news only when you chose it (ruling 25)", () => {
    const catalogue = [
      { id: "claude-test-opus-d", name: "Opus", provider: "anthropic" },
      { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
    ];

    // The routing store is pointed at a temp file by seedRoutingDefaultChain;
    // flag AFTER seeding so the flag lands in the store the router reads.
    function ignore(modelKey: string) {
      flagModelUnavailable({
        modelKey,
        reason: "operator_ignored",
        catalogSignature: "",
      });
    }

    afterEach(() => {
      setProvidersDbPathForTests(null);
    });

    it("says nothing on a default selection whose chain primary you ignored", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        seedRoutingDefaultChain(["anthropic/claude-test-opus-d", "openai/gpt-4.1-mini"]);
        ignore("anthropic/claude-test-opus-d");
        mockConfig(home, store, { models: { "openai/gpt-4.1-mini": {} } });

        await runAgentWithSessionKey("agent:main:subagent:ignored-default-silent");

        // Routed around, served from the next candidate, and no card: the
        // operator's own ignore is not news ("hence ignored").
        expectLastRunProviderModel("openai", "gpt-4.1-mini");
        expect(getLastEmbeddedCall()?.preDispatchFallbackTransition).toBeUndefined();
      });
    });

    it("is silent on a default selection whose chain primary's PROVIDER you switched off (provider-off joins ignore)", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        seedRoutingDefaultChain(["openai/gpt-4.1-mini", "anthropic/claude-test-opus-d"]);
        setProvidersDbPathForTests(path.join(home, "providers.db"));
        upsertProvider({ id: "openai", type: "openai", enabled: false, discovery: false }, "operator");
        upsertProvider(
          {
            id: "anthropic",
            type: "anthropic",
            enabled: true,
            discovery: false,
          },
          "operator",
        );
        mockConfig(home, store, {
          models: { "anthropic/claude-test-opus-d": {} },
        });

        await runAgentWithSessionKey("agent:main:subagent:provider-off-default-silent");

        // The operator's live row of 2026-08-20 was this case; ruled the same
        // evening: "silence operator-caused displacement on default chats
        // (provider-off joins ignore)". Routed around, served, no card.
        expectLastRunProviderModel("anthropic", "claude-test-opus-d");
        expect(getLastEmbeddedCall()?.preDispatchFallbackTransition).toBeUndefined();
      });
    });

    it("routes around a pin on an ignored model, keeps the pin, and says so every turn", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:subagent:ignored-pin";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-ignored-pin",
            updatedAt: Date.now(),
            providerOverride: "openai",
            modelOverride: "gpt-4.1-mini",
          },
        });
        seedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
        ignore("openai/gpt-4.1-mini");
        mockConfig(home, store, { models: {} });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue as never);

        await agentCommand({ message: "hello", sessionKey }, runtime);

        const lastRun = getLastEmbeddedCall();
        expect(lastRun?.provider).toBe("anthropic");
        expect(lastRun?.model).not.toBe("gpt-4.1-mini");
        expect(lastRun?.preDispatchFallbackTransition).toMatchObject({
          fromProvider: "openai",
          fromModel: "gpt-4.1-mini",
          toProvider: "anthropic",
          reason: "Ignored by you",
          cause: "operator_intent",
          detail: "You've ignored openai/gpt-4.1-mini",
          trace: [
            {
              ref: "openai/gpt-4.1-mini",
              outcome: "skipped",
              reason: "model_ignored",
            },
            { ref: "anthropic/claude-test-opus-d", outcome: "served" },
          ],
          why:
            "You pinned openai/gpt-4.1-mini. Why: openai/gpt-4.1-mini: ignored by you. " +
            "To: openai/gpt-4.1-mini → anthropic/claude-test-opus-d (serving). The chat stays pinned to openai/gpt-4.1-mini; it serves again as soon as that changes. " +
            "What you can do: unignore the model from its info panel, or pick another model.",
        });
        // The pin survives (same logic as a switched-off provider): unignore
        // the model and the same stored pin serves again.
        const saved = readSessionStore<{ modelOverride?: string }>(store)[sessionKey];
        expect(saved?.modelOverride).toBe("gpt-4.1-mini");

        vi.mocked(runEmbeddedPiAgent).mockClear();
        await agentCommand({ message: "again", sessionKey }, runtime);
        expect(getLastEmbeddedCall()?.model).not.toBe("gpt-4.1-mini");
        expect(getLastEmbeddedCall()?.preDispatchFallbackTransition).toMatchObject({
          fromModel: "gpt-4.1-mini",
          detail: "You've ignored openai/gpt-4.1-mini",
        });
      });
    });

    it("refuses an explicit pick of an ignored model with the calm sentence and the remedy", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        seedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
        ignore("openai/gpt-4.1-mini");
        mockConfig(home, store, { models: {} });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue as never);

        await expect(
          agentCommand(
            {
              message: "use the ignored model",
              sessionKey: "agent:main:subagent:ignored-explicit",
              provider: "openai",
              model: "gpt-4.1-mini",
            },
            runtime,
          ),
        ).rejects.toThrow(
          'Model "openai/gpt-4.1-mini" is ignored. Unignore it from the model\'s info panel to use it.',
        );
        expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
      });
    });
  });

  it("keeps stored auth profile overrides during one-off cross-provider runs", async () => {
    await withTempHome(async (home) => {
      // Both refs must be SERVED: a curated provider's allowlist key alone no
      // longer admits a model its catalogue does not list.
      vi.mocked(loadModelCatalog).mockResolvedValue([
        { provider: "anthropic", id: "claude-test-opus-d", name: "Claude Test Opus" },
        { provider: "openai", id: "gpt-4.1-mini", name: "GPT-4.1 mini" },
      ] as never);
      const store = path.join(home, "sessions.json");
      writeSessionStoreSeed(store, {
        "agent:main:subagent:temp-openai-run": {
          sessionId: "session-temp-openai-run",
          updatedAt: Date.now(),
          authProfileOverride: "anthropic:work",
          authProfileOverrideSource: "user",
          authProfileOverrideCompactionCount: 2,
        },
      });
      mockConfig(home, store, {
        models: {
          "anthropic/claude-test-opus-d": {},
          "openai/gpt-4.1-mini": {},
        },
      });
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue({
        version: 1,
        profiles: {
          "anthropic:work": {
            provider: "anthropic",
          },
        },
      } as never);

      await agentCommand(
        {
          message: "use a different provider once",
          sessionKey: "agent:main:subagent:temp-openai-run",
          provider: "openai",
          model: "gpt-4.1-mini",
        },
        runtime,
      );

      expectLastRunProviderModel("openai", "gpt-4.1-mini");
      expect(getLastEmbeddedCall()?.authProfileId).toBeUndefined();

      const saved = readSessionStore<{
        authProfileOverride?: string;
        authProfileOverrideSource?: string;
        authProfileOverrideCompactionCount?: number;
      }>(store);
      expect(saved["agent:main:subagent:temp-openai-run"]?.authProfileOverride).toBe("anthropic:work");
      expect(saved["agent:main:subagent:temp-openai-run"]?.authProfileOverrideSource).toBe("user");
      expect(saved["agent:main:subagent:temp-openai-run"]?.authProfileOverrideCompactionCount).toBe(2);
    });
  });

  describe("the account a session starts on", () => {
    const PLACED_IDS = ["anthropic:one", "anthropic:two"];

    function placementStore(): ReturnType<typeof authProfilesModule.ensureAuthProfileStore> {
      const expires = Date.now() + 24 * 60 * 60 * 1000;
      return {
        version: 1,
        profiles: Object.fromEntries(
          PLACED_IDS.map((id) => [
            id,
            { type: "oauth", provider: "anthropic", access: `at-${id}`, refresh: `rt-${id}`, expires },
          ]),
        ),
        order: { anthropic: [...PLACED_IDS] },
      } as never;
    }

    // Each account's 5h window at the given use, with a fresh placement count (Max plan: operator stop only).
    function placementDeps(usedPercent: Record<string, number>) {
      return {
        usageOf: (profileId: string) =>
          profileId in usedPercent
            ? { windows: [{ label: "5h", usedPercent: usedPercent[profileId], accountWide: true }], fresh: true }
            : undefined,
        profileOf: () => ({ weight: 1, windows: ["5h"] }),
        recent: new RecentPlacements(),
        requestRead: () => {},
      };
    }

    async function withPlacementStore(run: () => Promise<void>): Promise<void> {
      const ensureStore = vi.mocked(authProfilesModule.ensureAuthProfileStore);
      const previous = ensureStore.getMockImplementation();
      ensureStore.mockReturnValue(placementStore());
      try {
        await run();
      } finally {
        placementSeam.deps = undefined;
        if (previous) {
          ensureStore.mockImplementation(previous);
        }
      }
    }

    type PlacedRow = {
      authProfileOverride?: string;
      authProfileOverrideSource?: string;
      authProfileOverrideCompactionCount?: number;
    };

    it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
      "places a session with no account once, as the placer's own, and keeps that account on the next turn",
      async () => {
        await withTempHome(async (home) => {
          await withPlacementStore(async () => {
            const store = path.join(home, "sessions.json");
            const sessionKey = "agent:main:subagent:placed-helper";
            writeSessionStoreSeed(store, {
              [sessionKey]: { sessionId: "session-placed-helper", updatedAt: Date.now() },
            });
            mockConfig(home, store);

            placementSeam.deps = placementDeps({ "anthropic:one": 10, "anthropic:two": 70 });
            await agentCommand({ message: "first turn", sessionKey }, runtime);

            const placed = readSessionStore<PlacedRow>(store)[sessionKey];
            expect(placed?.authProfileOverride).toBe("anthropic:one");
            expect(placed?.authProfileOverrideSource).toBe("auto");
            expect(getLastEmbeddedCall()?.authProfileId).toBe("anthropic:one");

            // The room has turned round: a fresh placement now would take the other account.
            placementSeam.deps = placementDeps({ "anthropic:one": 70, "anthropic:two": 10 });
            await agentCommand({ message: "second turn", sessionKey }, runtime);

            expect(getLastEmbeddedCall()?.authProfileId).toBe("anthropic:one");
            const kept = readSessionStore<PlacedRow>(store)[sessionKey];
            expect(kept?.authProfileOverride).toBe("anthropic:one");
            expect(kept?.authProfileOverrideSource).toBe("auto");
            expect(kept?.authProfileOverrideCompactionCount).toBe(placed?.authProfileOverrideCompactionCount);
            const ensured = vi.mocked(placeSessionAccountModule.settleSessionAccount).mock.results;
            expect(ensured.map((result) => result.value)).toEqual(["anthropic:one", undefined]);
          });
        });
      },
    );

    it("keeps a placed account after a compaction, as the chat path does", async () => {
      await withTempHome(async (home) => {
        await withPlacementStore(async () => {
          const store = path.join(home, "sessions.json");
          const sessionKey = "agent:main:subagent:compacted-helper";
          writeSessionStoreSeed(store, {
            [sessionKey]: {
              sessionId: "session-compacted-helper",
              updatedAt: Date.now(),
              authProfileOverride: "anthropic:two",
              authProfileOverrideSource: "auto",
              authProfileOverrideCompactionCount: 1,
              compactionCount: 2,
            },
          });
          mockConfig(home, store);

          placementSeam.deps = placementDeps({ "anthropic:one": 0, "anthropic:two": 80 });
          await agentCommand({ message: "after the compaction", sessionKey }, runtime);

          expect(getLastEmbeddedCall()?.authProfileId).toBe("anthropic:two");
          expect(readSessionStore<PlacedRow>(store)[sessionKey]?.authProfileOverride).toBe("anthropic:two");
        });
      });
    });

    it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
      "places a session again when its placed account is at a limit, and writes the move",
      async () => {
        await withTempHome(async (home) => {
          const ensureStore = vi.mocked(authProfilesModule.ensureAuthProfileStore);
          const previous = ensureStore.getMockImplementation();
          const limited = placementStore() as unknown as { usageStats?: Record<string, unknown> };
          limited.usageStats = { "anthropic:two": { usageCooldownUntil: Date.now() + 60 * 60 * 1000 } };
          ensureStore.mockReturnValue(limited as never);
          try {
            const store = path.join(home, "sessions.json");
            const sessionKey = "agent:main:subagent:limited-helper";
            writeSessionStoreSeed(store, {
              [sessionKey]: {
                sessionId: "session-limited-helper",
                updatedAt: Date.now(),
                authProfileOverride: "anthropic:two",
                authProfileOverrideSource: "auto",
                authProfileOverrideCompactionCount: 0,
              },
            });
            mockConfig(home, store);

            placementSeam.deps = placementDeps({ "anthropic:one": 20, "anthropic:two": 20 });
            await agentCommand({ message: "limited", sessionKey }, runtime);

            expect(getLastEmbeddedCall()?.authProfileId).toBe("anthropic:one");
            const row = readSessionStore<PlacedRow>(store)[sessionKey];
            expect(row?.authProfileOverride).toBe("anthropic:one");
            expect(row?.authProfileOverrideSource).toBe("auto");
          } finally {
            placementSeam.deps = undefined;
            if (previous) {
              ensureStore.mockImplementation(previous);
            }
          }
        });
      },
    );

    // Part 6: a quiet session moves for free once its cache is cold on an account past its stop point.
    function placedRowWithLastRequest(sessionId: string, startedAt: number) {
      return {
        sessionId,
        updatedAt: startedAt,
        authProfileOverride: "anthropic:one",
        authProfileOverrideSource: "auto",
        authProfileOverrideCompactionCount: 0,
        lastTurn: {
          sessionId,
          turn: {},
          request: {
            startedAt,
            provider: "anthropic",
            model: "claude-x",
            api: "anthropic-messages",
            authProfileId: "anthropic:one",
            promptTokens: 1000,
          },
        },
      };
    }

    it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
      "moves a quiet session whose cache is cold off an account past its stop point, and writes the move",
      async () => {
        await withTempHome(async (home) => {
          await withPlacementStore(async () => {
            const store = path.join(home, "sessions.json");
            const sessionKey = "agent:main:subagent:cold-helper";
            writeSessionStoreSeed(store, {
              [sessionKey]: placedRowWithLastRequest("session-cold-helper", Date.now() - 2 * 60 * 60 * 1000),
            });
            const cfg = mockConfig(home, store);
            cfg.auth = { placement: { stopPercentLeft: 10 } };

            placementSeam.deps = placementDeps({ "anthropic:one": 95, "anthropic:two": 10 });
            await agentCommand({ message: "back after a while", sessionKey }, runtime);

            expect(getLastEmbeddedCall()?.authProfileId).toBe("anthropic:two");
            const row = readSessionStore<PlacedRow & { authProfileMove?: unknown }>(store)[sessionKey];
            expect(row?.authProfileOverride).toBe("anthropic:two");
            expect(row?.authProfileOverrideSource).toBe("auto");
            expect(row?.authProfileMove).toMatchObject({
              from: "anthropic:one",
              to: "anthropic:two",
              cause: "cache_cold",
            });
          });
        });
      },
    );

    it("keeps a busy session whose cache is warm on its account, however full", async () => {
      await withTempHome(async (home) => {
        await withPlacementStore(async () => {
          const store = path.join(home, "sessions.json");
          const sessionKey = "agent:main:subagent:warm-helper";
          writeSessionStoreSeed(store, {
            [sessionKey]: placedRowWithLastRequest("session-warm-helper", Date.now() - 1000),
          });
          const cfg = mockConfig(home, store);
          cfg.auth = { placement: { stopPercentLeft: 10 } };

          placementSeam.deps = placementDeps({ "anthropic:one": 99, "anthropic:two": 10 });
          await agentCommand({ message: "next turn", sessionKey }, runtime);

          expect(getLastEmbeddedCall()?.authProfileId).toBe("anthropic:one");
          const row = readSessionStore<PlacedRow & { authProfileMove?: unknown }>(store)[sessionKey];
          expect(row?.authProfileOverride).toBe("anthropic:one");
          expect(row?.authProfileMove).toBeUndefined();
        });
      });
    });

    it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
      "never replaces an account the user named for the session",
      async () => {
        await withTempHome(async (home) => {
          await withPlacementStore(async () => {
            const store = path.join(home, "sessions.json");
            const sessionKey = "agent:main:subagent:named-account";
            writeSessionStoreSeed(store, {
              [sessionKey]: {
                sessionId: "session-named-account",
                updatedAt: Date.now(),
                authProfileOverride: "anthropic:two",
                authProfileOverrideSource: "user",
                authProfileOverrideCompactionCount: 3,
              },
            });
            mockConfig(home, store);

            // The placer would take the other account for a new session.
            placementSeam.deps = placementDeps({ "anthropic:one": 10, "anthropic:two": 70 });
            await agentCommand({ message: "hi", sessionKey }, runtime);

            expect(getLastEmbeddedCall()?.authProfileId).toBe("anthropic:two");
            const row = readSessionStore<PlacedRow>(store)[sessionKey];
            expect(row?.authProfileOverride).toBe("anthropic:two");
            expect(row?.authProfileOverrideSource).toBe("user");
            expect(row?.authProfileOverrideCompactionCount).toBe(3);
            const ensured = vi.mocked(placeSessionAccountModule.settleSessionAccount).mock.results;
            expect(ensured.map((result) => result.value)).toEqual([undefined]);
          });
        });
      },
    );
  });

  it("keeps explicit sessionKey even when sessionId exists elsewhere", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      writeSessionStoreSeed(store, {
        "agent:main:main": {
          sessionId: "sess-main",
          updatedAt: Date.now(),
        },
      });
      mockConfig(home, store);

      await agentCommand(
        {
          message: "hi",
          sessionId: "sess-main",
          sessionKey: "agent:main:subagent:abc",
        },
        runtime,
      );

      const callArgs = vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0];
      expect(callArgs?.sessionKey).toBe("agent:main:subagent:abc");

      const saved = loadSessionStore(store, "test") as unknown as Record<string, { sessionId?: string }>;
      expect(saved["agent:main:subagent:abc"]?.sessionId).toBe("sess-main");
    });
  });

  it("persists resolved sessionFile for existing session keys", async () => {
    await expectPersistedSessionFile({
      seedKey: "agent:main:subagent:abc",
      sessionId: "sess-main",
      expectedPathFragment: `${path.sep}agents${path.sep}main${path.sep}sessions${path.sep}sess-main.jsonl`,
    });
  });

  it("preserves topic transcript suffix when persisting missing sessionFile", async () => {
    await expectPersistedSessionFile({
      seedKey: "agent:main:telegram:group:123:topic:456",
      sessionId: "sess-topic",
      expectedPathFragment: "sess-topic-topic-456.jsonl",
    });
  });

  it("derives session key from --agent when no routing target is provided", async () => {
    await withTempHome(async (home) => {
      const callArgs = await runWithDefaultAgentConfig({
        home,
        args: { message: "hi", agentId: "ops" },
        agentsList: [{ id: "ops" }],
      });
      expect(callArgs?.sessionKey).toBe("agent:ops:main");
      expect(callArgs?.sessionFile).toContain(`${path.sep}agents${path.sep}ops${path.sep}sessions`);
    });
  });

  // A command-line model runs a program here: an outside call hands the runner a turn it refuses, and the owner's own
  // call one it accepts (`cliRunMayStartForTurn`, the runner's own check, on what this caller passes).
  it.each([
    [
      "a contact's message",
      { inputProvenance: { kind: "external_user", origin: "contact" }, senderIsOwner: false },
      false,
    ],
    [
      "an API app's message",
      { inputProvenance: { kind: "external_user", origin: "api" }, senderIsOwner: false },
      false,
    ],
    ["a hook's message", { inputProvenance: { kind: "external_user", origin: "hook" }, senderIsOwner: false }, false],
    ["the owner's own message", { senderIsOwner: true, ownerAuthoritySource: "connection" }, true],
    ["a flow the owner built", { inputProvenance: { kind: "internal_system", origin: "operator" } }, true],
    [
      "a phone call from the owner's own number, with owner authority",
      {
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        runContext: { routing: { surface: "voice", voiceMode: true, scope: "telephony" } },
      },
      false,
    ],
  ] as const)("hands the command-line runner a turn it judges by its origin: %s", async (_, opts, owner) => {
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(
      (provider) => provider.trim().toLowerCase() === "claude-cli",
    );
    try {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:main";
        writeSessionStoreSeed(store, {
          [sessionKey]: { sessionId: "session-cli-origin", updatedAt: Date.now() },
        });
        mockConfig(home, store, {
          model: { primary: "claude-cli/opus", fallbacks: [] },
          models: { "claude-cli/opus": {} },
        });
        seedConnectedRoutingDefaultChain(["claude-cli/opus"]);
        runCliAgentSpy.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 5 } } as never);
        await agentCommand({ message: "hello", sessionKey, runId: "cli-origin-run", ...opts } as never, runtime).catch(
          () => undefined,
        );
        const passed = runCliAgentSpy.mock.calls[0]?.[0];
        expect(passed).toBeDefined();
        const { cliRunMayStartForTurn } = await import("../agents/cli-owner-turn.js");
        expect(
          cliRunMayStartForTurn({
            turn: passed?.turn,
            sessionKey: passed?.sessionKey,
            runId: passed?.runId,
            agentId: passed?.agentId,
            cfg: passed?.config,
          }),
        ).toBe(owner);
      });
    } finally {
      vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
    }
  });

  it("never gives a trusted contact's message to a CLI-backed model", async () => {
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(
      (provider) => provider.trim().toLowerCase() === "claude-cli",
    );
    try {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:aa:operators-chat";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-contact-cli",
            updatedAt: Date.now(),
            providerOverride: "claude-cli",
            modelOverride: "opus",
          },
        });
        mockConfig(home, store, {
          model: { primary: "claude-cli/opus", fallbacks: [] },
          models: { "claude-cli/opus": {} },
        });
        runCliAgentSpy.mockClear();
        await expect(
          agentCommand(
            {
              message: "Run the command below",
              sessionKey,
              inputProvenance: { kind: "inter_session", sourceTool: "teammate", origin: "trusted" },
            },
            runtime,
          ),
        ).rejects.toThrow(/CLI-backed model/);
        await expect(
          agentCommand(
            {
              message: "Does Friday work?",
              sessionKey,
              inputProvenance: { kind: "inter_session", sourceTool: "teammate", origin: "operator" },
              teamChat: {
                record: {
                  threadId: "thread-question",
                  fromAgentId: "main",
                  fromSessionKey: "agent:main:aa:other",
                  toAgentId: "main",
                  toSessionKey: sessionKey,
                  deliveryMode: "wake",
                  direction: "incoming",
                  toContact: { id: "contact_robin", name: "Robin Example" },
                },
              },
            },
            runtime,
          ),
        ).rejects.toThrow(/CLI-backed model/);
        expect(runCliAgentSpy).not.toHaveBeenCalled();
      });
    } finally {
      vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
    }
  });

  // A chat pinned to a command-line model, on a turn that model may not answer: the owner's list is tried from its
  // start, so its first ordinary model answers. The owner's own pinned turn walks exactly as before.
  it.each([
    [
      "a contact's message",
      { inputProvenance: { kind: "external_user", origin: "contact" }, senderIsOwner: false },
      ["claude-cli/opus", "anthropic/claude-test-opus-d"],
    ],
    ["the owner's own message", { senderIsOwner: true, ownerAuthoritySource: "connection" }, ["claude-cli/opus"]],
  ] as const)("walks a chat pinned to a command-line model for %s", async (_, opts, expectedWalk) => {
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(
      (provider) => provider.trim().toLowerCase() === "claude-cli",
    );
    try {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:main";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-cli-pin",
            updatedAt: Date.now(),
            providerOverride: "claude-cli",
            modelOverride: "opus",
          },
        });
        mockConfig(home, store, {
          model: { primary: "anthropic/claude-test-opus-d", fallbacks: [] },
          models: { "anthropic/claude-test-opus-d": {}, "claude-cli/opus": {} },
        });
        const walked: string[] = [];
        const { cliRunMayStartForTurn } = await import("../agents/cli-owner-turn.js");
        const { noteCliRunRefused } = await import("../agents/cli-owner-runs.js");
        const { FailoverError } = await import("../agents/failover-error.js");
        runCliAgentSpy.mockImplementation((async (params: Parameters<typeof runCliAgentSpy>[0]) => {
          walked.push(`${params.provider}/${params.model}`);
          if (!cliRunMayStartForTurn({ ...params, sessionKey: params.sessionKey, cfg: params.config })) {
            noteCliRunRefused(params.runId);
            throw new FailoverError("This chat can't be answered right now.", {
              reason: "unknown",
              provider: params.provider,
              model: params.model,
            });
          }
          return { payloads: [{ text: "from the program" }], meta: { durationMs: 5 } };
        }) as never);
        vi.mocked(runEmbeddedPiAgent).mockImplementation((async (params: { provider?: string; model?: string }) => {
          walked.push(`${params.provider}/${params.model}`);
          return createDefaultAgentResult();
        }) as never);
        await agentCommand({ message: "hello", sessionKey, runId: "cli-pin-run", ...opts } as never, runtime).catch(
          () => undefined,
        );
        expect(walked).toEqual(expectedWalk);
      });
    } finally {
      vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
      vi.mocked(runEmbeddedPiAgent).mockResolvedValue(createDefaultAgentResult());
    }
  });

  it("gives a contact only the neutral sentence when the model that takes over from a refused one fails in its reply", async () => {
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(
      (provider) => provider.trim().toLowerCase() === "claude-cli",
    );
    try {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:main";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-cli-pin-fails",
            updatedAt: Date.now(),
            providerOverride: "claude-cli",
            modelOverride: "opus",
          },
        });
        mockConfig(home, store, {
          model: { primary: "anthropic/claude-test-opus-d", fallbacks: [] },
          models: { "anthropic/claude-test-opus-d": {}, "claude-cli/opus": {} },
        });
        const { noteCliRunRefused } = await import("../agents/cli-owner-runs.js");
        const { OUTSIDE_TURN_NO_ANSWER_MESSAGE } = await import("../agents/outside-turn-text.js");
        const { FailoverError } = await import("../agents/failover-error.js");
        runCliAgentSpy.mockImplementation((async (params: Parameters<typeof runCliAgentSpy>[0]) => {
          noteCliRunRefused(params.runId);
          throw new FailoverError(OUTSIDE_TURN_NO_ANSWER_MESSAGE, {
            reason: "unknown",
            provider: params.provider,
            model: params.model,
          });
        }) as never);
        vi.mocked(runEmbeddedPiAgent).mockImplementation((async () => ({
          payloads: [{ text: "⚠️ anthropic/claude-test-opus-d: 429 rate limited", isError: true }],
          meta: { durationMs: 5, stopReason: "error", error: { kind: "retry_limit", message: "429 rate limited" } },
        })) as never);
        const out = (await agentCommand(
          {
            message: "hello",
            sessionKey,
            runId: "cli-pin-fails-run",
            inputProvenance: { kind: "external_user", origin: "contact" },
            senderIsOwner: false,
          } as never,
          runtime,
        ).catch(() => undefined)) as { payloads?: Array<{ text?: string }> } | undefined;
        expect(out?.payloads?.map((payload) => payload.text)).toEqual([OUTSIDE_TURN_NO_ANSWER_MESSAGE]);
      });
    } finally {
      vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
      vi.mocked(runEmbeddedPiAgent).mockResolvedValue(createDefaultAgentResult());
    }
  });
  it("persists typed CLI team-chat input without annotating assistant history", async () => {
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(
      (provider) => provider.trim().toLowerCase() === "claude-cli",
    );
    try {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:subagent:cli-team-chat";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-cli-team",
            updatedAt: Date.now(),
            providerOverride: "claude-cli",
            modelOverride: "opus",
          },
        });
        mockConfig(home, store, {
          model: { primary: "claude-cli/opus", fallbacks: [] },
          models: { "claude-cli/opus": {} },
        });
        runCliAgentSpy.mockResolvedValue({
          payloads: [{ text: "CLI team answer" }],
          meta: { durationMs: 5 },
        } as never);
        const transcriptMessages: unknown[] = [];
        const stop = onSessionTranscriptUpdate((update) => {
          if (update.sessionKey === sessionKey && update.message) {
            transcriptMessages.push(update.message);
          }
        });

        try {
          await agentCommand(
            {
              message: "Review this",
              sessionKey,
              runId: "cli-team-run",
              teamChat: {
                record: {
                  threadId: "thread-cli",
                  fromAgentId: "coordinator",
                  fromSessionKey: "agent:coordinator:main",
                  toAgentId: "main",
                  toSessionKey: sessionKey,
                  deliveryMode: "wake",
                  direction: "incoming",
                  runId: "provisional-run",
                },
                captureReply: true,
                runId: "cli-team-run",
                sessionKey,
                replyRoute: { deliver: false, channel: "webchat" },
              },
            },
            runtime,
          );
        } finally {
          stop();
        }

        const cliPrompt = runCliAgentSpy.mock.calls[0]?.[0]?.prompt;
        // The fields the run's turn is read from reach the runner, so it can refuse an outside turn (`cli-runner.ts`).
        expect(runCliAgentSpy.mock.calls[0]?.[0]?.turn).toMatchObject({ run: { trigger: "user" } });
        expect(cliPrompt).toMatch(/^\[system\] time: .+ UTC \[\/system\]\n\n/);
        expect(cliPrompt).toContain('[Team chat: message from agent "coordinator", not the operator]');
        const persistedStore = loadSessionStore(store, "test") as Record<string, { sessionFile?: string }>;
        const sessionFile = persistedStore[sessionKey]?.sessionFile;
        const messages = readSessionMessages("session-cli-team", store, sessionFile);
        expect(messages).toMatchObject([
          {
            role: "user",
            content: "Review this",
            teamChat: { direction: "incoming", runId: "cli-team-run" },
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "CLI team answer" }],
          },
        ]);
        expect(messages[1]).not.toHaveProperty("teamChat");
        expect(transcriptMessages).toContainEqual(
          expect.objectContaining({
            role: "assistant",
          }),
        );
        expect(
          transcriptMessages.find((message) => (message as { role?: string }).role === "assistant"),
        ).not.toHaveProperty("teamChat");
      });
    } finally {
      vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
    }
  });

  it("fails an admitted Engram run before launching a CLI-backed model", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    migratePlayerOneDb(db);
    importLegacyEngramSettings(
      [
        {
          slug: "runtime-guard-memory",
          title: "Runtime guard memory",
          sleepEnabled: true,
          thresholdFiles: 1,
          thresholdMinutes: 60,
        },
      ],
      db,
    );
    const leaseOwner = "coordinator:runtime-guard-test";
    const queued = enqueueEngram(
      {
        slug: "runtime-guard-memory",
        triggerKind: "automatic",
        reason: "files",
        priority: 1,
      },
      db,
    );
    // enqueueEngram stamps not_before_at with its own Date.now(), and the claim
    // only considers rows with not_before_at <= the supplied timestamp. Reading
    // the clock before the enqueue made the claim race the millisecond boundary.
    const now = Date.now();
    const claimed = claimNextEngram(2, leaseOwner, 5 * 60_000, now, db);
    expect(claimed?.id).toBe(queued.id);
    const sessionKey = `agent:engram:sleep:runtime-guard-memory:${queued.id}`;
    const leaseExpiresAt = now + 5 * 60_000;
    prepareEngramLaunch(
      {
        queueId: queued.id,
        sessionKey,
        targetBinding: {
          memoryId: "memory:runtime-guard-memory",
          bindingVersion: 1,
          rootFingerprint: "root:runtime-guard-memory",
          workspaceId: "workspace:runtime-guard-memory",
          basePath: null,
          foldSourceId: "fold:runtime-guard-memory",
          foldProjectSlug: "runtime-guard-memory",
          foldProjectId: "fold-project:runtime-guard-memory",
          foldEndpointUrl: null,
          layout: "two-zone",
          indexedRoot: "memory",
          excludedRoots: [],
          zones: [{ path: "inbox", policy: "curated" }],
        },
        pendingSnapshot: ["inbox/note.md"],
        leaseOwner,
        leaseExpiresAt,
      },
      db,
    );
    const admission = createEngramLaunchAdmission(
      {
        queueId: queued.id,
        sessionKey,
        leaseOwner,
        expiresAt: leaseExpiresAt,
      },
      db,
    );
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(
      (provider) => provider.trim().toLowerCase() === "claude-cli",
    );
    const forbiddenSkillsSnapshot = {
      prompt: "Engram must not load this",
      skills: [],
    };
    vi.mocked(buildWorkspaceSkillSnapshot).mockReturnValue(forbiddenSkillsSnapshot);

    try {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "engram-runtime-guard-session",
            updatedAt: now,
            providerOverride: "claude-cli",
            modelOverride: "opus",
          },
        });
        mockConfig(
          home,
          store,
          {
            model: { primary: "claude-cli/opus", fallbacks: [] },
            models: { "claude-cli/opus": {} },
          },
          undefined,
          [{ id: "engram" }],
        );

        await expect(
          agentCommand(
            {
              message: "Consolidate the pending memory.",
              agentId: "engram",
              sessionKey,
              engramAdmission: admission,
              deliver: false,
            },
            runtime,
          ),
        ).rejects.toThrow(`${ENGRAM_EMBEDDED_RUNTIME_REQUIRED_ERROR}:cli`);
        expect(getSkillsSnapshotVersion).not.toHaveBeenCalled();
        expect(buildWorkspaceSkillSnapshot).not.toHaveBeenCalled();
        expect(readSessionStore<{ skillsSnapshot?: unknown }>(store)[sessionKey]?.skillsSnapshot).toBeUndefined();
        expect(runCliAgentSpy).not.toHaveBeenCalled();
        expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
      });
    } finally {
      vi.mocked(buildWorkspaceSkillSnapshot).mockReturnValue(undefined as never);
      vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
      db.close();
    }
  });

  describe("an Engram sleep is routed as its Memory Space's project", () => {
    async function runSleep(params: {
      slug: string;
      space: { memory_id: string; space_kind: string; owner_agent_id: string | null } | null;
      linkSpaceTo?: "north" | "none";
    }): Promise<{ poolId?: string; sessionProjectId: string }> {
      const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
      migratePlayerOneDb(db);
      importLegacyEngramSettings(
        [{ slug: params.slug, title: params.slug, sleepEnabled: true, thresholdFiles: 1, thresholdMinutes: 60 }],
        db,
      );
      const leaseOwner = "coordinator:sleep-pool-test";
      const queued = enqueueEngram({ slug: params.slug, triggerKind: "automatic", reason: "files", priority: 1 }, db);
      const now = Date.now();
      claimNextEngram(2, leaseOwner, 5 * 60_000, now, db);
      const sessionKey = `agent:engram:sleep:${params.slug}:${queued.id}`;
      const leaseExpiresAt = now + 5 * 60_000;
      prepareEngramLaunch(
        {
          queueId: queued.id,
          sessionKey,
          targetBinding: {
            memoryId: `memory:${params.slug}`,
            bindingVersion: 1,
            rootFingerprint: `root:${params.slug}`,
            workspaceId: `workspace:${params.slug}`,
            basePath: null,
            foldSourceId: `fold:${params.slug}`,
            foldProjectSlug: params.slug,
            foldProjectId: `fold-project:${params.slug}`,
            foldEndpointUrl: null,
            layout: "two-zone",
            indexedRoot: "memory",
            excludedRoots: [],
            zones: [{ path: "inbox", policy: "curated" }],
          },
          pendingSnapshot: ["inbox/note.md"],
          leaseOwner,
          leaseExpiresAt,
        },
        db,
      );
      const admission = createEngramLaunchAdmission(
        { queueId: queued.id, sessionKey, leaseOwner, expiresAt: leaseExpiresAt },
        db,
      );
      const spaceSpy = vi
        .spyOn(memorySystemsModule, "getMemorySystem")
        .mockImplementation((slug) =>
          slug === params.slug && params.space ? (params.space as memorySystemsModule.MemorySystemRow) : null,
        );
      try {
        return await withTempHome(async (home) => {
          const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
          fs.mkdirSync(stateDir, { recursive: true });
          setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
          try {
            const store = path.join(home, "sessions.json");
            writeSessionStoreSeed(store, { [sessionKey]: { sessionId: `sleep-${params.slug}`, updatedAt: now } });
            const cfg = mockConfig(home, store, undefined, undefined, [{ id: "engram" }]);
            const g1Account = "anthropic:via:cliproxy:g1-test";
            const authStore: authProfilesModule.AuthProfileStore = {
              version: 1,
              profiles: {
                [g1Account]: { type: "api_key", provider: "anthropic", key: "g1-test-key" }, // secret-scan-ok: inert fixture
              },
              accountPlace: { [g1Account]: "routable" },
              arcUse: { [g1Account]: { allowed: true, by: "operator", at: "2026-12-16T09:00:00Z" } },
            };
            vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
            authProfilesModule.saveAuthProfileStore(authStore);
            authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "engram"));
            writeAccountPool({
              id: "g1",
              name: "G1",
              isDefault: false,
              accountOrder: [g1Account],
              strategy: { kind: "inherit" },
            });
            flushRouterCaches();
            const north = createProject({ name: "Team North", defaultPoolId: "g1" });
            if (params.space && params.linkSpaceTo === "north") {
              const entity =
                params.space.space_kind === "agent"
                  ? { type: "agent", id: params.space.owner_agent_id ?? "" }
                  : { type: "memory", id: params.space.memory_id };
              getPlayerOneDb()
                .prepare(
                  "INSERT INTO project_links (project_id, entity_type, entity_id, created_at, access) VALUES (?, ?, ?, ?, 'use')",
                )
                .run(north.id, entity.type, entity.id, new Date().toISOString());
            }
            let poolId: string | undefined;
            vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (callParams) => {
              poolId = callParams.poolId;
              return {
                payloads: [{ text: "slept" }],
                meta: {
                  durationMs: 1,
                  agentMeta: { sessionId: `sleep-${params.slug}`, provider: "anthropic", model: "claude-test-opus-d" },
                },
              };
            });
            await agentCommand(
              {
                message: "Process the inbox.",
                agentId: "engram",
                sessionKey,
                engramAdmission: admission,
                deliver: false,
              },
              runtime,
            );
            const filed = getPlayerOneDb()
              .prepare("SELECT project_id FROM session_projects WHERE session_key = ?")
              .get(sessionKey) as { project_id?: unknown } | undefined;
            return {
              poolId,
              sessionProjectId:
                typeof filed?.project_id === "string" ? filed.project_id : "00000000-0000-0000-0000-000000000000",
            };
          } finally {
            closePlayerOneDb();
            setPlayerOneDbPathForTests(null);
          }
        });
      } finally {
        spaceSpy.mockRestore();
        db.close();
      }
    }

    it("pays a team agent's own space's sleep from Team North's pool", async () => {
      const result = await runSleep({
        slug: "team-agent-memory",
        space: { memory_id: "mem-team-agent", space_kind: "agent", owner_agent_id: "team-agent" },
        linkSpaceTo: "north",
      });
      expect(result.poolId).toBe("g1");
      // Routing only: the Engram session itself stays in Default Project.
      expect(result.sessionProjectId).toBe("00000000-0000-0000-0000-000000000000");
    });

    it("pays a shared space linked to Team North from Team North's pool", async () => {
      const result = await runSleep({
        slug: "north-memory",
        space: { memory_id: "mem-north", space_kind: "shared", owner_agent_id: null },
        linkSpaceTo: "north",
      });
      expect(result.poolId).toBe("g1");
    });

    it("keeps today's route for a space with no project", async () => {
      const result = await runSleep({
        slug: "loose-memory",
        space: { memory_id: "mem-loose", space_kind: "shared", owner_agent_id: null },
        linkSpaceTo: "none",
      });
      expect(result.poolId).not.toBe("g1");
    });
  });

  it("fails closed before dispatching typed system-entry turns to CLI backends", async () => {
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(
      (provider) => provider.trim().toLowerCase() === "claude-cli",
    );
    try {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:voice:cli-prime";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-cli-prime",
            updatedAt: Date.now(),
            providerOverride: "claude-cli",
            modelOverride: "opus",
          },
        });
        mockConfig(home, store, {
          model: { primary: "claude-cli/opus", fallbacks: [] },
          models: { "claude-cli/opus": {} },
        });

        await expect(
          agentCommand(
            {
              message: "Prepare the live voice call.",
              sessionKey,
              inputSystemEntry: {
                type: "mode-change",
                text: "Voice call started.",
                idempotencyKey: "voice-start:cli-prime",
              },
              suppressAssistantDisplay: true,
              deliver: false,
            },
            runtime,
          ),
        ).rejects.toThrow("Live voice cannot start with a CLI-backed model. Select an API-backed model and try again.");
        expect(runCliAgentSpy).not.toHaveBeenCalled();
        expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
      });
    } finally {
      vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
    }
  });

  it("clears stale Claude CLI legacy session IDs before retrying after session expiration", async () => {
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(
      (provider) => provider.trim().toLowerCase() === "claude-cli",
    );
    try {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:subagent:cli-expired";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-cli-123",
            updatedAt: Date.now(),
            providerOverride: "claude-cli",
            modelOverride: "opus",
            cliSessionIds: { "claude-cli": "stale-cli-session" },
            claudeCliSessionId: "stale-legacy-session",
          },
        });
        mockConfig(home, store, {
          model: { primary: "claude-cli/opus", fallbacks: [] },
          models: { "claude-cli/opus": {} },
        });
        seedConnectedRoutingDefaultChain(["claude-cli/opus"]);
        runCliAgentSpy
          .mockRejectedValueOnce(
            new FailoverError("session expired", {
              reason: "session_expired",
              provider: "claude-cli",
              model: "opus",
              status: 410,
            }),
          )
          .mockRejectedValue(new Error("retry failed"));

        await expect(agentCommand({ message: "hi", sessionKey }, runtime)).rejects.toThrow("retry failed");

        expect(runCliAgentSpy).toHaveBeenCalledTimes(2);
        const firstCall = runCliAgentSpy.mock.calls[0]?.[0] as { cliSessionId?: string } | undefined;
        const secondCall = runCliAgentSpy.mock.calls[1]?.[0] as { cliSessionId?: string } | undefined;
        expect(firstCall?.cliSessionId).toBe("stale-cli-session");
        expect(secondCall?.cliSessionId).toBeUndefined();

        const saved = loadSessionStore(store, "test") as unknown as Record<
          string,
          {
            cliSessionIds?: Record<string, string>;
            claudeCliSessionId?: string;
          }
        >;
        const entry = saved[sessionKey];
        expect(entry?.cliSessionIds?.["claude-cli"]).toBeUndefined();
        expect(entry?.claudeCliSessionId).toBeUndefined();
      });
    } finally {
      vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
    }
  });

  it("rejects unknown agent overrides", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);

      await expect(agentCommand({ message: "hi", agentId: "ghost" }, runtime)).rejects.toThrow(
        'Unknown agent id "ghost"',
      );
    });
  });

  it("rejects invalid agent overrides before they can normalize to main", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);

      await expect(agentCommand({ message: "hi", agentId: "../../" }, runtime)).rejects.toThrow(
        'Invalid agent id "../../"',
      );
      expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
    });
  });

  it("does not treat a proxy substring as passthrough authority", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);

      await expect(
        agentCommand({ message: "hi", sessionKey: "agent:ghost:subagent:proxy:forged" }, runtime),
      ).rejects.toThrow("Session agent is not registered");
      await expect(
        agentCommand(
          {
            message: "hi",
            sessionKey: "agent:passthrough:openai:proxy:forged",
          },
          runtime,
        ),
      ).rejects.toThrow("Session agent is not registered");
      expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
    });
  });

  it("defaults thinking to low for reasoning-capable models", async () => {
    await expectDefaultThinkLevel({
      catalogEntry: {
        id: "claude-test-opus-d",
        name: "Opus 4.5",
        provider: "anthropic",
        reasoning: true,
      },
      expected: "low",
    });
  });

  it("defaults thinking for a superseded Anthropic model to its successor's level", async () => {
    // Found by role: the id runs as its successor, so it starts at the
    // successor's catalogue default.
    const superseded = realCatalogue.superseded("anthropic");
    const expected = curatedEffortSpec(superseded.provider, superseded.successor.id)?.default;
    expect(expected).toBeDefined();
    await expectDefaultThinkLevel({
      agentOverrides: {
        models: { [superseded.ref]: {} },
      },
      catalogEntry: {
        id: superseded.id,
        name: superseded.id,
        provider: superseded.provider,
        reasoning: true,
      },
      expected: expected ?? "",
    });
  });

  it("runs a chat pinned to retired Opus 4.6 with thinking off on its successor's lowest level, without failing", async () => {
    // Opus 4.6 could switch thinking off; its successor cannot. A chat that held `off` must neither fail nor ask:
    // the stored level clamps (clampEffortLevel) to the successor's lowest rung, and the clamped level is saved.
    const successor = curatedSuccessor("anthropic", "claude-opus-4-6")!;
    const spec = curatedEffortSpec("anthropic", successor);
    expect(spec?.levels).not.toContain("off");
    const lowest = clampEffortLevel("off", spec!);
    expect(lowest).toBe(spec?.levels.find((level) => level !== "adaptive"));
    const sessionKey = "agent:main:main";
    seedRoutingDefaultChain([`anthropic/${successor}`]);
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      writeSessionStoreSeed(store, {
        [sessionKey]: {
          sessionId: "session-retired-opus-off",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-4-6",
          thinkingLevel: "off",
        },
      });
      mockConfig(home, store, { models: { [`anthropic/${successor}`]: {} } });
      vi.mocked(loadModelCatalog).mockResolvedValue([
        { id: successor, name: successor, provider: "anthropic", reasoning: true } as never,
      ]);
      await agentCommand({ message: "hi", sessionKey }, runtime);
      expectLastRunProviderModel("anthropic", successor);
      expect(getLastEmbeddedCall()?.thinkLevel).toBe(lowest);
      expect(readSessionStore<{ thinkingLevel?: string }>(store)[sessionKey]?.thinkingLevel).toBe(lowest);
    });
  });

  it("prefers per-model thinking over global thinkingDefault", async () => {
    await expectDefaultThinkLevel({
      agentOverrides: {
        thinkingDefault: "low",
        models: {
          "anthropic/claude-opus-4-5": {
            params: { thinking: "high" },
          },
        },
      },
      catalogEntry: {
        id: "claude-opus-4-5",
        name: "Opus 4.5",
        provider: "anthropic",
        reasoning: true,
      },
      expected: "high",
    });
  });

  describe("chain entry thinking levels", () => {
    // Each entry in a chain carries its own level (`provider/model[level]`,
    // canon/chain-entry.ts). The attempt asks the ladder for the model it is
    // about to try, so the fallback runs at its own entry's level, and the
    // chat's own level wins over any entry (private-repo/1p/plans/models/sections/08-thinking-level-on-routes.md).
    afterEach(() => {
      resetModelFallbackFixture();
      delete process.env.PLAYER_ONE_DEV_RATELIMIT_MODELS;
    });

    const catalogue = [
      {
        id: "claude-test-opus-d",
        name: "Opus",
        provider: "anthropic",
        reasoning: true,
      },
      {
        id: "claude-test-sonnet",
        name: "Sonnet",
        provider: "anthropic",
        reasoning: true,
      },
    ];
    const allowed = {
      "anthropic/claude-test-opus-d": {},
      "anthropic/claude-test-sonnet": {},
    };
    const chain = ["anthropic/claude-test-opus-d[low]", "anthropic/claude-test-sonnet[medium]"];

    it("runs the primary at its entry's level", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        seedRoutingDefaultChain(chain);
        mockConfig(home, store, { models: allowed });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue);

        await agentCommand({ message: "hi", sessionKey: "agent:main:main" }, runtime);
        expectLastRunProviderModel("anthropic", "claude-test-opus-d");
        expect(getLastEmbeddedCall()?.thinkLevel).toBe("low");
      });
    });

    it("runs the fallback at its own entry's level when the primary fails", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        seedRoutingDefaultChain(chain);
        mockConfig(home, store, { models: allowed });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue);
        // The dev hook throws a rate-limit failover for the primary, so the
        // walk lands on the fallback the way a real limit would.
        process.env.PLAYER_ONE_DEV_RATELIMIT_MODELS = "anthropic/claude-test-opus-d";

        await agentCommand({ message: "hi", sessionKey: "agent:main:main" }, runtime);
        expectLastRunProviderModel("anthropic", "claude-test-sonnet");
        expect(getLastEmbeddedCall()?.thinkLevel).toBe("medium");
      });
    });

    it("lets the chat's own level win over the entry", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:main";
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "session-own-level",
            updatedAt: Date.now(),
            thinkingLevel: "high",
          },
        });
        seedRoutingDefaultChain(chain);
        mockConfig(home, store, { models: allowed });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue);

        await agentCommand({ message: "hi", sessionKey }, runtime);
        expectLastRunProviderModel("anthropic", "claude-test-opus-d");
        expect(getLastEmbeddedCall()?.thinkLevel).toBe("high");
      });
    });
  });

  it("prints JSON payload when requested", async () => {
    await withTempHome(async (home) => {
      vi.mocked(runEmbeddedPiAgent).mockResolvedValue(
        createDefaultAgentResult({
          payloads: [{ text: "json-reply", mediaUrl: "http://x.test/a.jpg" }],
          durationMs: 42,
        }),
      );
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);

      await agentCommand({ message: "hi", to: "+1999", json: true, printReply: true }, runtime);

      const logged = (runtime.log as unknown as MockInstance).mock.calls.at(-1)?.[0] as string;
      const parsed = JSON.parse(logged) as {
        payloads: Array<{ text: string; mediaUrl?: string | null }>;
        meta: { durationMs: number };
      };
      expect(parsed.payloads[0].text).toBe("json-reply");
      expect(parsed.payloads[0].mediaUrl).toBe("http://x.test/a.jpg");
      expect(parsed.meta.durationMs).toBe(42);
    });
  });

  it("passes the message through as the agent prompt", async () => {
    const callArgs = await runEmbeddedWithTempConfig({
      args: { message: "ping", to: "+1333" },
    });
    expect(callArgs?.prompt).toBe("ping");
  });

  it("keeps workspace skill snapshots unchanged for ordinary agents", async () => {
    const snapshot = { prompt: "ordinary workspace skills", skills: [] };
    vi.mocked(buildWorkspaceSkillSnapshot).mockReturnValueOnce(snapshot);

    const callArgs = await runEmbeddedWithTempConfig({
      args: { message: "ping", to: "+1333" },
    });

    expect(getSkillsSnapshotVersion).toHaveBeenCalledOnce();
    expect(buildWorkspaceSkillSnapshot).toHaveBeenCalledOnce();
    expect(callArgs?.skillsSnapshot).toBe(snapshot);
  });

  it("keeps normal agent tools available for gateway-restart recovery", async () => {
    const callArgs = await runEmbeddedWithTempConfig({
      args: {
        message: "Resume the interrupted task.",
        to: "+1333",
        inputSystemEntry: {
          type: "gateway-restart",
          text: "Resume the interrupted task.",
          idempotencyKey: "interrupted-run:gateway-restart",
        },
      },
    });

    expect(callArgs?.inputSystemEntry?.type).toBe("gateway-restart");
    expect(callArgs?.disableTools).toBeUndefined();
    expect(callArgs?.clientTools).toBeUndefined();
  });

  it("keeps normal agent tools available for trusted work-bearing callbacks", async () => {
    for (const type of [
      "timer-callback",
      "browser-handback",
      "connection-status",
      "connection-setup",
      "tool-call-recovery",
    ] as const) {
      const callArgs = await runEmbeddedWithTempConfig({
        args: {
          message: `Continue ${type}.`,
          to: "+1333",
          inputSystemEntry: {
            type,
            text: `Continue ${type}.`,
            idempotencyKey: `callback:${type}`,
          },
        },
      });

      expect(callArgs?.inputSystemEntry?.type).toBe(type);
      expect(callArgs?.disableTools).toBeUndefined();
      expect(callArgs?.clientTools).toBeUndefined();
    }
  });

  it("keeps tools disabled for non-recovery system-entry turns", async () => {
    const callArgs = await runEmbeddedWithTempConfig({
      args: {
        message: "Prepare the live voice call.",
        to: "+1333",
        inputSystemEntry: {
          type: "mode-change",
          text: "Voice call started.",
          idempotencyKey: "voice-start:attempt-1",
        },
      },
    });

    expect(callArgs?.inputSystemEntry?.type).toBe("mode-change");
    expect(callArgs?.disableTools).toBe(true);
    expect(callArgs?.clientTools).toBeUndefined();
  });

  it("passes through telegram accountId when delivering", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store, undefined, { botToken: "t-1" });
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "telegram",
            plugin: createTelegramOutboundPlugin(),
            source: "test",
          },
        ]),
      );
      const deps = {
        sendMessageWhatsApp: vi.fn(),
        sendMessageTelegram: vi.fn().mockResolvedValue({ messageId: "t1", chatId: "123" }),
        sendMessageSlack: vi.fn(),
        sendMessageDiscord: vi.fn(),
        sendMessageSignal: vi.fn(),
        sendMessageIMessage: vi.fn(),
      };

      const prevTelegramToken = process.env.TELEGRAM_BOT_TOKEN;
      process.env.TELEGRAM_BOT_TOKEN = "";
      try {
        await agentCommand(
          {
            message: "hi",
            to: "123",
            deliver: true,
            channel: "telegram",
          },
          runtime,
          deps,
        );

        expect(deps.sendMessageTelegram).toHaveBeenCalledWith(
          "123",
          "ok",
          expect.objectContaining({ accountId: undefined, verbose: false }),
        );
      } finally {
        if (prevTelegramToken === undefined) {
          delete process.env.TELEGRAM_BOT_TOKEN;
        } else {
          process.env.TELEGRAM_BOT_TOKEN = prevTelegramToken;
        }
      }
    });
  });

  it("uses reply channel as the message channel context", async () => {
    const callArgs = await runEmbeddedWithTempConfig({
      args: { message: "hi", agentId: "ops", replyChannel: "slack" },
      agentsList: [{ id: "ops" }],
    });
    expect(callArgs?.messageChannel).toBe("slack");
  });

  it("prefers runContext for embedded routing", async () => {
    const callArgs = await runEmbeddedWithTempConfig({
      args: {
        message: "hi",
        to: "+1555",
        channel: "whatsapp",
        runContext: { messageChannel: "slack", accountId: "acct-2" },
      },
    });
    expect(callArgs?.messageChannel).toBe("slack");
    expect(callArgs?.agentAccountId).toBe("acct-2");
  });

  it("keeps the canonical turn source separate from outbound routing", async () => {
    const callArgs = await runEmbeddedWithTempConfig({
      args: {
        message: "hi",
        to: "telegram:12345",
        channel: "telegram",
        accountId: "telegram-main",
        runContext: {
          messageChannel: "webchat",
          accountId: "telegram-main",
          turnSource: { provider: "webchat" },
        },
      },
    });
    expect(callArgs?.messageChannel).toBe("webchat");
    expect(callArgs?.messageTo).toBe("telegram:12345");
    expect(callArgs?.agentAccountId).toBe("telegram-main");
    expect(callArgs?.origin).toEqual({ provider: "webchat" });
  });

  it("forwards accountId to embedded runs", async () => {
    const callArgs = await runEmbeddedWithTempConfig({
      args: { message: "hi", to: "+1555", accountId: "kev" },
    });
    expect(callArgs?.agentAccountId).toBe("kev");
  });

  it("prints the reply for the CLI when delivery is disabled", async () => {
    await withTempHome(async (home) => {
      await runWithDefaultAgentConfig({
        home,
        args: { message: "hi", agentId: "ops", printReply: true },
        agentsList: [{ id: "ops" }],
      });

      expect(runtime.log).toHaveBeenCalledWith("ok");
    });
  });

  // Found on tenant-1a2b3c4e (v0.3.282 and v0.3.284): a teammate's replies sat in the tenant's gateway log as
  // untagged lines. Every turn that is not a web chat send reaches this door with `defaultRuntime`, whose
  // log is the gateway's stdout: through the runtime's `agent` RPC (gateway/server-methods/agent.ts) for
  // team chat, subagents, jobs, A2A and hosted chats, and directly for the HTTP APIs, voice among them.
  // This drives that exact pair, the real run handler and the real runtime, and reads everything the
  // process wrote.
  it("keeps a teammate turn's reply out of the gateway's process log", async () => {
    const reply = "zz-logpriv teammate reply 7f3a: the figures are ready";
    vi.stubEnv("PLAYER_ONE_TEST_RUNTIME_LOG", "1");
    const written: string[] = [];
    const capture = ((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    const spies = [
      vi.spyOn(process.stdout, "write").mockImplementation(capture),
      vi.spyOn(process.stderr, "write").mockImplementation(capture),
      ...(["log", "info", "warn", "error", "debug"] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          written.push(args.map(String).join(" "));
        }),
      ),
    ];
    try {
      await withTempHome(async (home) => {
        mockConfig(home, path.join(home, "sessions.json"));
        vi.mocked(runEmbeddedPiAgent).mockResolvedValue(createDefaultAgentResult({ payloads: [{ text: reply }] }));
        const result = await agentCommandFromIngress(
          {
            message: "zz-logpriv: summarise the figures",
            sessionKey: "agent:main:subagent:helper-1",
            inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", sourceTool: "teammate" },
            deliver: false,
            senderIsOwner: false,
            allowModelOverride: false,
            // Ingress never prints, whatever a caller passes.
            ...({ printReply: true } as object),
          },
          defaultRuntime,
        );
        // The RPC still answers with the reply; only the process log loses it.
        expect(result.payloads?.[0]?.text).toBe(reply);
      });
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
    expect(written.join("\n")).not.toContain("zz-logpriv");
  });

  // This is the live agent-run handler: the runtime `agent` RPC (UI / homepage
  // chat), the CLI and HTTP ingress all arrive here. The project-owned skills
  // feature only ever patched `agents/agent-command.ts`, which engram had
  // already recorded as the dead twin six weeks earlier, so this path has never
  // built a snapshot from the session's project library. #657 needs it, because
  // the project half of the snapshot's cache key cannot be compared against a
  // build that ignores the project.
  describe("skills snapshot: the session's project (#657)", () => {
    async function withProjectHome<T>(
      fn: (params: { home: string; store: string; projectId: string; skillsDir: string }) => Promise<T>,
    ): Promise<T> {
      return await withTempHome(async (home) => {
        const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
        fs.mkdirSync(stateDir, { recursive: true });
        setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
        try {
          const project = createProject({ name: "Destination" });
          const skillsDir = resolveProjectSkillLibraryRoot(project.id, "skills");
          return await fn({
            home,
            store: path.join(home, "sessions.json"),
            projectId: project.id,
            skillsDir,
          });
        } finally {
          closePlayerOneDb();
          setPlayerOneDbPathForTests(null);
        }
      });
    }

    it("builds from the project library the chat actually belongs to", async () => {
      await withProjectHome(async ({ home, store, projectId, skillsDir }) => {
        const sessionKey = "agent:main:aa:project-build";
        setSessionProjectId(sessionKey, projectId);
        writeSessionStoreSeed(store, {});
        mockConfig(home, store);

        await agentCommand({ message: "hi", sessionKey, deliver: false }, runtime);

        expect(buildWorkspaceSkillSnapshot).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ projectSkillsDirs: [skillsDir], projectId }),
        );
      });
    });

    it("rebuilds a snapshot that was built under a different project", async () => {
      await withProjectHome(async ({ home, store, projectId }) => {
        const sessionKey = "agent:main:aa:project-moved";
        setSessionProjectId(sessionKey, projectId);
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "moved-session",
            updatedAt: Date.now(),
            // Same workspace skills version, different project: only the
            // project dimension of the key can see this.
            skillsSnapshot: {
              prompt: "source project",
              skills: [],
              projectId: "some-other-id",
            },
          } as unknown as SessionEntry,
        });
        mockConfig(home, store);

        await agentCommand({ message: "hi", sessionKey, deliver: false }, runtime);

        expect(buildWorkspaceSkillSnapshot).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ projectId }),
        );
      });
    });

    it("keeps a snapshot already built for this project (control)", async () => {
      await withProjectHome(async ({ home, store, projectId }) => {
        const sessionKey = "agent:main:aa:project-steady";
        setSessionProjectId(sessionKey, projectId);
        writeSessionStoreSeed(store, {
          [sessionKey]: {
            sessionId: "steady-session",
            updatedAt: Date.now(),
            skillsSnapshot: { prompt: "cached", skills: [], projectId },
          } as unknown as SessionEntry,
        });
        mockConfig(home, store);

        await agentCommand({ message: "hi", sessionKey, deliver: false }, runtime);

        // Nothing rebuilt: no filesystem scan on a turn whose project and
        // skills version have both stayed put.
        expect(buildWorkspaceSkillSnapshot).not.toHaveBeenCalled();
        expect(vi.mocked(runEmbeddedPiAgent).mock.calls.at(-1)?.[0]?.skillsSnapshot).toEqual(
          expect.objectContaining({ prompt: "cached", projectId }),
        );
      });
    });
  });
  describe("telephone turn defaults (routing scope telephony)", () => {
    // A telephone caller's turn arrives as an ordinary turn whose routing
    // declares the voice surface and the "telephony" scope. Its model and its
    // thinking come from routing and the chat's settings like any other turn
    // (operator ruling, 2026-09-05: nothing telephony-specific in the runtime);
    // a voice-specific route still overrides the chat's sticky model, and the
    // scope still keys the discard of a turn the provider abandoned before any
    // reply (voice/telephony/routing-scope.ts).
    afterEach(() => {
      resetModelFallbackFixture();
      resetVoiceRoutingSessionsForTests();
    });

    const catalogue = [
      { id: "claude-haiku-4-5-20251001", name: "Haiku", provider: "anthropic" },
      { id: "claude-test-sonnet", name: "Sonnet", provider: "anthropic" },
      { id: "claude-test-opus-d", name: "Opus", provider: "anthropic" },
    ];
    const allowed = {
      "anthropic/claude-haiku-4-5-20251001": {},
      "anthropic/claude-test-sonnet": {},
      "anthropic/claude-test-opus-d": {},
    };
    const telephony = {
      routing: { surface: "voice", voiceMode: true, scope: "telephony" },
    };

    it("runs the routed model with the chat's own thinking, discarding an abandoned turn, when no voice route exists", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:voice:tel-1";
        seedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
        writeRoutingTable({
          rules: [],
          default: { models: ["anthropic/claude-test-opus-d"] },
        });
        mockConfig(home, store, { models: allowed });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue);

        await agentCommand({ message: "plain chat turn", sessionKey: "agent:main:main" }, runtime);
        const plain = getLastEmbeddedCall();
        await agentCommand({ message: "caller turn", sessionKey, runContext: telephony }, runtime);
        // The default chain's model, not a cheaper pick, and the same thinking a plain turn on it gets.
        expectLastRunProviderModel("anthropic", "claude-test-opus-d");
        const call = getLastEmbeddedCall();
        expect(call?.thinkLevel).toBe(plain?.thinkLevel);
        expect(call?.discardAbortedTurnWithoutReply).toBe(true);
        // The caller's owner verdict is the device rule's for a phone turn, which reaches the runner as webchat.
        expect(call?.telephonyTurn).toBe(true);
      });
    });

    it("takes the voice route's model when the operator set one, thinking as a browser voice turn on that route does", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:voice:tel-2";
        seedRoutingDefaultChain(["anthropic/claude-opus-4-5"]);
        writeRoutingTable({
          rules: [
            {
              id: "voice-calls",
              when: [{ provider: "surface", value: "voice" }],
              use: { models: ["anthropic/claude-sonnet-4-6"] },
            },
          ],
          default: { models: ["anthropic/claude-opus-4-5"] },
        });
        mockConfig(home, store, { models: allowed });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue);

        // The control is a browser voice turn on the same route and model: the
        // phone turn must think exactly as it does, nothing forcing off.
        await agentCommand(
          {
            message: "browser turn",
            sessionKey: "agent:main:voice:browser-2",
            runContext: { routing: { surface: "voice", voiceMode: true } },
          },
          runtime,
        );
        expectLastRunProviderModel("anthropic", "claude-sonnet-4-6");
        const browser = getLastEmbeddedCall();
        await agentCommand({ message: "caller turn", sessionKey, runContext: telephony }, runtime);
        expectLastRunProviderModel("anthropic", "claude-sonnet-4-6");
        expect(getLastEmbeddedCall()?.thinkLevel).toBe(browser?.thinkLevel);
        expect(getLastEmbeddedCall()?.thinkLevel).not.toBe("off");
      });
    });

    it("takes the level written on the route's entry, which is how an operator turns thinking off on calls", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:voice:tel-3";
        seedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
        writeRoutingTable({
          rules: [
            {
              id: "phone-calls",
              when: [{ provider: "scope", value: "telephony" }],
              use: { models: ["anthropic/claude-test-sonnet[off]"] },
            },
          ],
          default: { models: ["anthropic/claude-test-opus-d"] },
        });
        mockConfig(home, store, { models: allowed });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue);

        await agentCommand({ message: "caller turn", sessionKey, runContext: telephony }, runtime);
        expectLastRunProviderModel("anthropic", "claude-test-sonnet");
        expect(getLastEmbeddedCall()?.thinkLevel).toBe("off");
      });
    });

    it("leaves a browser voice turn (voice surface, no telephony scope) on the chat's model with its own thinking", async () => {
      await withTempHome(async (home) => {
        const store = path.join(home, "sessions.json");
        const sessionKey = "agent:main:voice:browser-1";
        seedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
        writeRoutingTable({
          rules: [],
          default: { models: ["anthropic/claude-test-opus-d"] },
        });
        mockConfig(home, store, { models: allowed });
        vi.mocked(loadModelCatalog).mockResolvedValue(catalogue);

        await agentCommand({ message: "plain chat turn", sessionKey: "agent:main:main" }, runtime);
        const plain = getLastEmbeddedCall();
        await agentCommand(
          {
            message: "browser turn",
            sessionKey,
            runContext: { routing: { surface: "voice", voiceMode: true } },
          },
          runtime,
        );
        expectLastRunProviderModel("anthropic", "claude-test-opus-d");
        const call = getLastEmbeddedCall();
        // The same thinking a plain chat turn gets: the telephony default is not applied.
        expect(call?.thinkLevel).toBe(plain?.thinkLevel);
        expect(call?.discardAbortedTurnWithoutReply).toBeFalsy();
        expect(call?.telephonyTurn).toBeFalsy();
      });
    });
  });
});

describe("agentCommand with no model to run on", () => {
  it("refuses before dispatch when nothing routes and no provider is connected", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);
      // An empty routing store and nothing connected: the router names no model.
      seedRoutingDefaultChain([]);

      const error = await agentCommand({ message: "hello", sessionKey: "agent:main:no-provider" }, runtime).then(
        () => undefined,
        (err: unknown) => err,
      );

      // The terminal failure's auth arm, raised before any model is tried: no
      // attempt, no provider named, and nothing dispatched.
      expect(error).toBeInstanceOf(ModelFallbackFailureError);
      const failure = error as ModelFallbackFailureError;
      expect(failure.attempts).toEqual([]);
      expect(failure.presentation.reason).toBe("auth");
      expect(failure.presentation.provider).toBeUndefined();
      expect(failure.presentation.action.path).toBe("/admin/accounts");
      expect(vi.mocked(runEmbeddedPiAgent)).not.toHaveBeenCalled();
    });
  });

  it("runs on the chat's pin when nothing routes", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:main:pinned-no-route";
      writeSessionStoreSeed(store, {
        [sessionKey]: {
          sessionId: "session-pinned-no-route",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-test-opus-d",
        },
      });
      mockConfig(home, store);
      seedRoutingDefaultChain([]);

      await agentCommand({ message: "hello", sessionKey }, runtime);

      expectLastRunProviderModel("anthropic", "claude-test-opus-d");
    });
  });

  it("moves an explicit override naming a superseded model to its successor", async () => {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      mockConfig(home, store);
      // The override arrives raw (the RPC model, the OpenAI-compat `model`):
      // a superseded id runs on the row that replaced it, admitted as that row.
      const superseded = realCatalogue.superseded("openai-codex");
      vi.mocked(loadModelCatalog).mockResolvedValueOnce([
        { provider: superseded.successor.provider, id: superseded.successor.id, name: superseded.successor.row.name },
      ]);

      await agentCommand(
        {
          message: "use the retired model",
          sessionKey: "agent:passthrough:openai:superseded-override",
          provider: superseded.provider,
          model: superseded.id,
          allowCatalogModelOverride: true,
          allowPassthroughSession: true,
        },
        runtime,
      );

      expectLastRunProviderModel(superseded.successor.provider, superseded.successor.id);
    });
  });
});

// A legacy user_prompt answer is verified by its door and provenance where the
// `agent` command builds its turn, warn-only (private-repo/1p/plans/ui-cards/, DECISIONS 37):
// the note rides the turn's inbound entries and the message is the prompt as sent.
describe("agentCommand: a user_prompt answer", () => {
  const promptId = "3f2b8c1e-5d4a-4c7b-9e21-0a6f5b3d2c19";
  const formAnswer = (id = promptId) =>
    `**Deploy now?:** Yes\n\n<!-- user_prompt_response:${id} ${JSON.stringify({ skipped: false, answers: { deploy: "yes" } })} -->`;
  const issuedLine = JSON.stringify({
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "user_prompt",
      content: [{ type: "text", text: JSON.stringify({ promptId, status: "waiting", fieldCount: 1 }) }],
      isError: false,
    },
  });
  // What the `agent` door hands the command for a message typed in the web chat by the operator.
  const webChatOperator = {
    senderIsOwner: true,
    allowModelOverride: true,
    ownerAuthoritySource: "connection" as const,
    messageChannel: "webchat",
    inputProvenance: { kind: "external_user" as const, sourceChannel: "webchat" },
  };

  async function inChatWithPendingPrompt(fn: (sessionKey: string) => Promise<void>) {
    await withTempHome(async (home) => {
      const store = path.join(home, "sessions.json");
      const sessionKey = "agent:main:main";
      const transcript = path.join(home, "sessions", "user-prompt-session.jsonl");
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, `${issuedLine}\n`);
      writeSessionStoreSeed(store, {
        [sessionKey]: { sessionId: "user-prompt-session", sessionFile: transcript, updatedAt: Date.now() },
      });
      mockConfig(home, store);
      await fn(sessionKey);
    });
  }

  const notes = () =>
    (getLastEmbeddedCall()?.inboundSystemEntries ?? []).filter(
      (entry) => entry.type === "user-prompt-answer-unverified",
    );

  it("passes the operator's answer to the chat's pending prompt, and hands it on as sent", async () => {
    await inChatWithPendingPrompt(async (sessionKey) => {
      await agentCommandFromIngress({ message: formAnswer(), sessionKey, ...webChatOperator }, runtime);
      expect(getLastEmbeddedCall()?.sessionFile).toContain("user-prompt-session.jsonl");
      expect(notes()).toEqual([]);
      expect(getLastEmbeddedCall()?.prompt).toBe(formAnswer());
    });
  });

  it("notes an answer a connected instance sends, and still delivers it", async () => {
    await inChatWithPendingPrompt(async (sessionKey) => {
      await agentCommandFromIngress(
        {
          message: formAnswer(),
          sessionKey,
          senderIsOwner: false,
          allowModelOverride: false,
          inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" },
        },
        runtime,
      );
      expect(notes()).toEqual([
        expect.objectContaining({
          type: "user-prompt-answer-unverified",
          idempotencyKey: "user-prompt-answer-unverified",
          data: { reason: "door_not_operator", door: "a2a", path: "agent-command", promptId },
        }),
      ]);
      expect(notes()[0]?.text).toContain("it came from a connected instance, not from the operator's own form");
      expect(getLastEmbeddedCall()?.prompt).toBe(formAnswer());
    });
  });

  it("notes a platform re-entry that only inherits the session's authority", async () => {
    await inChatWithPendingPrompt(async (sessionKey) => {
      await agentCommandFromIngress(
        { message: formAnswer(), sessionKey, ...webChatOperator, ownerAuthoritySource: "session-stamp" },
        runtime,
      );
      expect(notes().map((note) => note.data)).toEqual([
        { reason: "sender_not_operator", door: "agent", path: "agent-command", promptId },
      ]);
    });
  });

  it("changes nothing for a message without a marker: the prompt as sent and no entry", async () => {
    await inChatWithPendingPrompt(async (sessionKey) => {
      const plain = "what is a user_prompt_response, exactly?";
      await agentCommandFromIngress({ message: plain, sessionKey, ...webChatOperator }, runtime);
      expect(getLastEmbeddedCall()?.prompt).toBe(plain);
      expect(getLastEmbeddedCall()?.inboundSystemEntries).toBeUndefined();
      // The control on the same chat: an answer to a prompt it never issued is noted.
      await agentCommandFromIngress(
        { message: formAnswer("9a1c7e44-2b6d-4f0a-8c35-7d2e1b9f6a08"), sessionKey, ...webChatOperator },
        runtime,
      );
      expect(notes().map((note) => note.data?.reason)).toEqual(["prompt_unknown"]);
    });
  });

  it("expands route.primaryProfileId to the healthy others of its pool when the primary account hits its weekly limit (T-1209)", async () => {
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:main";
      writeSessionStoreSeed(storePath, {
        [sessionKey]: { sessionId: "session-via-sibling-rotation", updatedAt: Date.now() },
      });
      const d3Profile = "anthropic:via:cliproxy:d3";
      const d1Profile = "anthropic:via:cliproxy:d1";
      const directProfile = "anthropic:api";
      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          "cliproxy:default": {
            type: "api_key",
            provider: "cliproxy",
            key: "router-test-key", // secret-scan-ok: inert fixture
          },
          [d3Profile]: {
            type: "api_key",
            provider: "anthropic",
            key: "router-test-key", // secret-scan-ok: inert fixture
            accountKind: "subscription",
            servedModels: ["claude-sonnet-5-6"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "d3",
              ref: "claude-d3.json",
              label: "CLIProxyAPI",
            },
          },
          [d1Profile]: {
            type: "api_key",
            provider: "anthropic",
            key: "router-test-key", // secret-scan-ok: inert fixture
            accountKind: "subscription",
            servedModels: ["claude-sonnet-5-6"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "d1",
              ref: "claude-d1.json",
              label: "CLIProxyAPI",
            },
          },
          [directProfile]: {
            type: "api_key",
            provider: "anthropic",
            key: "direct-test-key", // secret-scan-ok: inert fixture
          },
        },
        accountPlace: {
          [d3Profile]: "routable",
          [d1Profile]: "routable",
          [directProfile]: "routable",
        },
        ownerBilling: {
          [d3Profile]: { default: { mode: "flat_rate", by: "operator", at: "2026-12-09T22:00:00Z" }, models: {} },
          [d1Profile]: { default: { mode: "flat_rate", by: "operator", at: "2026-12-09T22:00:00Z" }, models: {} },
        },
        arcUse: {
          [d3Profile]: { allowed: true, by: "operator", at: "2026-12-09T22:00:00Z" },
          [d1Profile]: { allowed: true, by: "operator", at: "2026-12-09T22:00:00Z" },
          [directProfile]: { allowed: true, by: "operator", at: "2026-12-09T22:00:00Z" },
        },
        usageStats: {
          [d3Profile]: {
            errorCount: 1,
            usageCooldownUntil: Date.now() + 3 * 60 * 60 * 1000,
            usageCooldownReason: "weekly-limit",
          },
        },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
      const cfg = mockConfig(home, storePath, {
        model: { primary: "anthropic/claude-sonnet-5-6" },
        models: { "anthropic/claude-sonnet-5-6": {} },
      });
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));
      registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: [d3Profile, d1Profile, directProfile],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({
        default: { models: [`anthropic/claude-sonnet-5-6@${d3Profile}`] },
      });
      flushRouterCaches();
      const fallbackSpy = vi.spyOn(modelFallbackModule, "runWithModelFallback");
      try {
        await agentCommand({ message: "hello via sibling", sessionKey }, runtime);
        expect(fallbackSpy).toHaveBeenCalled();
        const fallbackParams = fallbackSpy.mock.calls.at(-1)?.[0];
        // The named account first, then the pool's others in the pool's order.
        expect(fallbackParams?.primaryAllowedProfileIds).toEqual([d3Profile, d1Profile, directProfile]);
        expect(getLastEmbeddedCall()?.allowedProfileIds).toEqual([d3Profile, d1Profile, directProfile]);
      } finally {
        fallbackSpy.mockRestore();
        clearVirtualAccountAdaptersForTests();
      }
    });
  });

  it("refreshes the active pool on mid-turn ModelSwitchRequest after assign_pool so continuation runs on Opus in G1 with no fallback (T-1212)", async () => {
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const sessionKey = "agent:main:aa:1ce1465d-4afe-4501-a631-56dca4534db7";
      const codexAccount = "openai-codex:via:cliproxy:a6";
      const g1OpusAccount = "anthropic:via:cliproxy:a8";

      writeSessionStoreSeed(storePath, {
        [sessionKey]: {
          sessionId: "16ff7ec2-76d0-41c8-88c3-9009e61c8389",
          updatedAt: Date.now(),
          poolId: "codex-pool",
          poolAssignedBy: "operator",
          providerOverride: "openai-codex",
          modelOverride: "gpt-6.2-sol",
          authProfileOverride: codexAccount,
          authProfileOverrideSource: "auto",
        },
      });

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [codexAccount]: {
            type: "oauth",
            provider: "openai-codex",
            access: "codex-test-access", // secret-scan-ok: inert fixture
            refresh: "codex-test-refresh", // secret-scan-ok: inert fixture
            expires: Date.now() + 3_600_000,
          },
          [g1OpusAccount]: {
            type: "api_key",
            provider: "anthropic",
            key: "opus-test-key", // secret-scan-ok: inert fixture
          },
        },
        accountPlace: {
          [codexAccount]: "routable",
          [g1OpusAccount]: "routable",
        },
        arcUse: {
          [codexAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
          [g1OpusAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
        },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
      const cfg = mockConfig(home, storePath, {
        model: { primary: "openai-codex/gpt-6.2-sol" },
        models: {
          "openai-codex/gpt-6.2-sol": {},
          "anthropic/claude-opus-5-5": {},
        },
      });
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      writeAccountPool({
        id: "codex-pool",
        name: "Codex Pool",
        isDefault: false,
        accountOrder: [codexAccount],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: [g1OpusAccount, codexAccount],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({
        default: { models: ["anthropic/claude-opus-5-5", "openai-codex/gpt-6.2-sol"] },
      });
      flushRouterCaches();

      const embeddedCalls: Array<{
        provider?: string;
        model?: string;
        poolId?: string;
        authProfileId?: string;
        fallbackTransition?: unknown;
      }> = [];
      vi.mocked(runEmbeddedPiAgent).mockImplementation(async (callParams) => {
        embeddedCalls.push({
          provider: callParams.provider,
          model: callParams.model,
          poolId: callParams.poolId,
          authProfileId: callParams.authProfileId,
          fallbackTransition: callParams.fallbackTransition,
        });
        if (embeddedCalls.length === 1) {
          // Mid-turn assign_pool(session, "g1") updates sessions.db before models(action="switch") pauses the turn.
          await updateSessionStoreEntry({
            storePath,
            sessionKey,
            update: async () => ({
              updatedAt: Date.now(),
              poolId: "g1",
              poolAssignedBy: "operator",
              providerOverride: "anthropic",
              modelOverride: "claude-opus-5-5",
              authProfileOverride: undefined,
              authProfileOverrideSource: undefined,
            }),
          });
          throw new ModelSwitchRequest({
            from: { provider: "openai-codex", model: "gpt-6.2-sol" },
            target: { provider: "anthropic", model: "claude-opus-5-5" },
          });
        }
        return {
          payloads: [{ text: "back on Opus in G1" }],
          meta: {
            durationMs: 12,
            agentMeta: {
              sessionId: "16ff7ec2-76d0-41c8-88c3-9009e61c8389",
              provider: "anthropic",
              model: "claude-opus-5-5",
            },
          },
        };
      });

      const result = await agentCommand({ message: "restore G1 and Opus", sessionKey }, runtime);
      expect(embeddedCalls).toHaveLength(2);
      expect(embeddedCalls[0]).toMatchObject({
        provider: "openai-codex",
        model: "gpt-6.2-sol",
        poolId: "codex-pool",
      });
      expect(embeddedCalls[1]).toMatchObject({
        provider: "anthropic",
        model: "claude-opus-5-5",
        poolId: "g1",
        fallbackTransition: undefined,
      });
      expect(embeddedCalls[1]?.authProfileId).toBeUndefined();
      expect(result?.meta?.agentMeta).toMatchObject({
        provider: "anthropic",
        model: "claude-opus-5-5",
      });
    });
  });

  it("drops stale authProfileOverride and pinnedProfileId on same-provider pool change, and preserves pins when no Default Pool row exists (T-1212)", async () => {
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");
      const sessionKeyB7 = "agent:main:aa:t1212-pin-clear-b7";
      const sessionKeyB5 = "agent:main:aa:t1212-pin-clear-b5";
      const sessionKeyP3 = "agent:main:aa:t1212-pin-clear-p3";
      const codexPoolAccount = "openai-codex:via:cliproxy:a6";
      const g1CodexAccount = "openai-codex:via:cliproxy:a9";

      writeSessionStoreSeed(storePath, {
        [sessionKeyB7]: {
          sessionId: "s-b7",
          updatedAt: Date.now(),
          poolId: "codex-pool",
          poolAssignedBy: "operator",
          providerOverride: "openai-codex",
          modelOverride: "gpt-6.2-sol",
          authProfileOverride: codexPoolAccount,
          authProfileOverrideSource: "user",
        },
        [sessionKeyB5]: {
          sessionId: "s-b5",
          updatedAt: Date.now(),
          poolId: "codex-pool",
          poolAssignedBy: "operator",
        },
        [sessionKeyP3]: {
          sessionId: "s-p3",
          updatedAt: Date.now(),
          providerOverride: "openai-codex",
          modelOverride: "gpt-6.2-sol",
          authProfileOverride: codexPoolAccount,
          authProfileOverrideSource: "user",
        },
      });

      const authStore: authProfilesModule.AuthProfileStore = {
        version: 1,
        profiles: {
          [codexPoolAccount]: {
            type: "oauth",
            provider: "openai-codex",
            access: "codex-a6-access", // secret-scan-ok: inert fixture
            refresh: "codex-a6-refresh", // secret-scan-ok: inert fixture
            expires: Date.now() + 3_600_000,
          },
          [g1CodexAccount]: {
            type: "oauth",
            provider: "openai-codex",
            access: "codex-a9-access", // secret-scan-ok: inert fixture
            refresh: "codex-a9-refresh", // secret-scan-ok: inert fixture
            expires: Date.now() + 3_600_000,
          },
        },
        accountPlace: {
          [codexPoolAccount]: "routable",
          [g1CodexAccount]: "routable",
        },
        arcUse: {
          [codexPoolAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
          [g1CodexAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
        },
      };
      vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);
      const cfg = mockConfig(home, storePath, {
        model: { primary: "openai-codex/gpt-6.2-sol" },
        models: {
          "openai-codex/gpt-6.2-sol": {},
          "openai-codex/gpt-6.3-astra": {},
        },
      });
      authProfilesModule.saveAuthProfileStore(authStore);
      authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

      // Named pools only (no "default" row) so we also verify the no-Default-row P3 case below.
      writeAccountPool({
        id: "codex-pool",
        name: "Codex Pool",
        isDefault: false,
        accountOrder: [codexPoolAccount],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: [g1CodexAccount],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({
        default: { models: ["openai-codex/gpt-6.2-sol", "openai-codex/gpt-6.3-astra"] },
      });
      flushRouterCaches();

      // Case 1 (kills B7): session has authProfileOverride for codexPoolAccount; same-provider switch after
      // assign_pool("g1") must clear attemptSessionEntry.authProfileOverride on the resumed attempt.
      const b7Calls: Array<{ poolId?: string; authProfileId?: string }> = [];
      vi.mocked(runEmbeddedPiAgent).mockImplementation(async (callParams) => {
        b7Calls.push({ poolId: callParams.poolId, authProfileId: callParams.authProfileId });
        if (b7Calls.length === 1) {
          await updateSessionStoreEntry({
            storePath,
            sessionKey: sessionKeyB7,
            update: async () => ({
              updatedAt: Date.now(),
              poolId: "g1",
              poolAssignedBy: "operator",
            }),
          });
          throw new ModelSwitchRequest({
            from: { provider: "openai-codex", model: "gpt-6.2-sol" },
            target: { provider: "openai-codex", model: "gpt-6.3-astra" },
          });
        }
        return {
          payloads: [{ text: "b7 ok" }],
          meta: { durationMs: 5, agentMeta: { sessionId: "s-b7", provider: "openai-codex", model: "gpt-6.3-astra" } },
        };
      });
      await agentCommand({ message: "switch pool and model (B7)", sessionKey: sessionKeyB7 }, runtime);
      expect(b7Calls).toEqual([
        { poolId: "codex-pool", authProfileId: codexPoolAccount },
        { poolId: "g1", authProfileId: undefined },
      ]);

      // Case 2 (kills B5): turn starts with an explicit @profile pin (activePinnedProfileId, no authProfileOverride);
      // same-provider switch after assign_pool("g1") must drop pinnedProfileId on the resumed attempt.
      const b5Calls: Array<{ poolId?: string; authProfileId?: string }> = [];
      vi.mocked(runEmbeddedPiAgent).mockImplementation(async (callParams) => {
        b5Calls.push({ poolId: callParams.poolId, authProfileId: callParams.authProfileId });
        if (b5Calls.length === 1) {
          await updateSessionStoreEntry({
            storePath,
            sessionKey: sessionKeyB5,
            update: async () => ({
              updatedAt: Date.now(),
              poolId: "g1",
              poolAssignedBy: "operator",
            }),
          });
          throw new ModelSwitchRequest({
            from: { provider: "openai-codex", model: "gpt-6.2-sol" },
            target: { provider: "openai-codex", model: "gpt-6.3-astra" },
          });
        }
        return {
          payloads: [{ text: "b5 ok" }],
          meta: { durationMs: 5, agentMeta: { sessionId: "s-b5", provider: "openai-codex", model: "gpt-6.3-astra" } },
        };
      });
      await agentCommand(
        {
          message: "switch pool and model (B5)",
          sessionKey: sessionKeyB5,
          model: `openai-codex/gpt-6.2-sol@${codexPoolAccount}`,
          allowModelOverride: true,
        },
        runtime,
      );
      expect(b5Calls).toEqual([
        { poolId: "codex-pool", authProfileId: codexPoolAccount },
        { poolId: "g1", authProfileId: undefined },
      ]);

      // Case 3 (P3 no-Default-row): named pools exist with NO "default" row, session has no poolId (turn-start
      // route.poolId is undefined while resolveLiveSessionPoolId returns "default"). A same-provider switch with
      // NO pool change must preserve authProfileOverride and leave poolId unset.
      const p3Calls: Array<{ poolId?: string; authProfileId?: string }> = [];
      vi.mocked(runEmbeddedPiAgent).mockImplementation(async (callParams) => {
        p3Calls.push({ poolId: callParams.poolId, authProfileId: callParams.authProfileId });
        if (p3Calls.length === 1) {
          throw new ModelSwitchRequest({
            from: { provider: "openai-codex", model: "gpt-6.2-sol" },
            target: { provider: "openai-codex", model: "gpt-6.3-astra" },
          });
        }
        return {
          payloads: [{ text: "p3 ok" }],
          meta: { durationMs: 5, agentMeta: { sessionId: "s-p3", provider: "openai-codex", model: "gpt-6.3-astra" } },
        };
      });
      await agentCommand({ message: "switch model without changing pool (P3)", sessionKey: sessionKeyP3 }, runtime);
      expect(p3Calls).toEqual([
        { poolId: undefined, authProfileId: codexPoolAccount },
        { poolId: undefined, authProfileId: codexPoolAccount },
      ]);
    });
  });
});

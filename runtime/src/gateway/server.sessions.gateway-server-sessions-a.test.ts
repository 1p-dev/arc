import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { WebSocket } from "ws";
import { realCatalogue } from "../../test/helpers/models.js";
import { registerRunModelSwitch } from "../agents/pi-embedded-runner/run/model-switch-seam.js";
import { acquireSessionWriteLock } from "../agents/session-write-lock.js";
import {
  resetModelFallbackFixture,
  seedConnectedRoutingDefaultChain,
} from "../agents/test-helpers/model-fallback-config-fixture.js";
import { sessionIndexOnMessage } from "../chat-catalog/session-index.js";
import {
  deleteChats,
  getChat,
  importChats,
  recordExternalUserActivity,
  transitionChatSessionIdentity,
} from "../chat-catalog/store.js";
import {
  createSessionTranscriptHeader,
  loadSessionStore,
  SessionStore,
  type SessionEntry,
} from "../config/sessions.js";
import { SPAWN_TITLE_SOURCE } from "../sessions/spawn-chat-identity.js";
import { deleteTrashItems, getTrashItem, putTrashItem } from "../trash/store.js";
import { captureChatTrashProof } from "./chat-trash-proof.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { startGatewayServerHarness, type GatewayServerHarness } from "./server.e2e-ws-harness.js";
import { createToolSummaryPreviewTranscriptLines } from "./session-preview.test-helpers.js";
import { performGatewaySessionReset } from "./session-reset-service.js";
import {
  connectOk,
  embeddedRunMock,
  installGatewayTestHooks,
  piSdkMock,
  rpcReq,
  testState,
  trackConnectChallengeNonce,
  writeSessionStore,
} from "./test-helpers.js";

async function getSessionsHandlers() {
  return (await import("./server-methods/sessions.js")).sessionsHandlers;
}

/**
 * The routed default these tests list. The router keeps only connected
 * providers' rows, and the gateway under test loads no provider extension
 * (openai's included), so the route runs on a fixture-catalogue provider,
 * connected the way this gateway reads its config: an auth profile in the
 * config file its loadConfig reads on every call. Restored when the test ends.
 */
const ROUTED_PROVIDER = "player-one-fixture-api";
const ROUTED_MODEL = "api-flagship";

async function connectRoutedProviderForGateway(): Promise<void> {
  const { deleteProvider, getProvider, upsertProvider } = await import("../agents/providers/store.js");
  const { flushRouterCaches } = await import("../agents/routing/router.js");
  const before = getProvider(ROUTED_PROVIDER);
  upsertProvider({ id: ROUTED_PROVIDER, type: ROUTED_PROVIDER, enabled: true, discovery: false }, "operator");
  flushRouterCaches();
  onTestFinished(() => {
    if (before) {
      upsertProvider(
        {
          id: before.id,
          type: before.type,
          enabled: before.enabled,
          discovery: before.discovery,
          ...(before.baseUrl ? { baseUrl: before.baseUrl } : {}),
          ...(before.api ? { api: before.api } : {}),
        },
        "operator",
      );
    } else {
      deleteProvider(ROUTED_PROVIDER);
    }
    flushRouterCaches();
  });
}

const sessionCleanupMocks = vi.hoisted(() => ({
  clearSessionQueues: vi.fn(() => ({
    followupCleared: 0,
    laneCleared: 0,
    keys: [],
  })),
  stopSubagentsForRequester: vi.fn(() => ({ stopped: 0 })),
}));

const bootstrapCacheMocks = vi.hoisted(() => ({
  clearBootstrapSnapshot: vi.fn(),
}));

const sessionHookMocks = vi.hoisted(() => ({
  triggerInternalHook: vi.fn(async () => {}),
}));

const subagentLifecycleHookMocks = vi.hoisted(() => ({
  runSubagentEnded: vi.fn(async () => {}),
}));

const subagentLifecycleHookState = vi.hoisted(() => ({
  hasSubagentEndedHook: true,
}));

const threadBindingMocks = vi.hoisted(() => ({
  unbindThreadBindingsBySessionKey: vi.fn((_params?: unknown) => []),
}));
const acpRuntimeMocks = vi.hoisted(() => ({
  cancel: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  getAcpRuntimeBackend: vi.fn(),
  requireAcpRuntimeBackend: vi.fn(),
}));
const acpManagerMocks = vi.hoisted(() => ({
  cancelSession: vi.fn(async () => {}),
  closeSession: vi.fn(async () => {}),
}));
const browserSessionTabMocks = vi.hoisted(() => ({
  closeTrackedBrowserTabsForSessions: vi.fn(async () => 0),
}));

vi.mock("../auto-reply/reply/queue.js", async () => {
  const actual = await vi.importActual<typeof import("../auto-reply/reply/queue.js")>("../auto-reply/reply/queue.js");
  return {
    ...actual,
    clearSessionQueues: sessionCleanupMocks.clearSessionQueues,
  };
});

vi.mock("../auto-reply/reply/abort.js", async () => {
  const actual = await vi.importActual<typeof import("../auto-reply/reply/abort.js")>("../auto-reply/reply/abort.js");
  return {
    ...actual,
    stopSubagentsForRequester: sessionCleanupMocks.stopSubagentsForRequester,
  };
});

vi.mock("../agents/bootstrap-cache.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/bootstrap-cache.js")>();
  return {
    ...actual,
    clearBootstrapSnapshot: bootstrapCacheMocks.clearBootstrapSnapshot,
  };
});

vi.mock("../hooks/internal-hooks.js", async () => {
  const actual = await vi.importActual<typeof import("../hooks/internal-hooks.js")>("../hooks/internal-hooks.js");
  return {
    ...actual,
    triggerInternalHook: sessionHookMocks.triggerInternalHook,
  };
});

vi.mock("../plugins/hook-runner-global.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/hook-runner-global.js")>();
  return {
    ...actual,
    getGlobalHookRunner: vi.fn(() => ({
      hasHooks: (hookName: string) => hookName === "subagent_ended" && subagentLifecycleHookState.hasSubagentEndedHook,
      runSubagentEnded: subagentLifecycleHookMocks.runSubagentEnded,
    })),
  };
});

vi.mock("../plugins/runtime/runtime-discord.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/runtime/runtime-discord.js")>();
  return {
    ...actual,
    createRuntimeDiscord: () => {
      const runtime = actual.createRuntimeDiscord();
      return {
        ...runtime,
        threadBindings: {
          ...runtime.threadBindings,
          unbindBySessionKey: (params: unknown) => threadBindingMocks.unbindThreadBindingsBySessionKey(params),
        },
      };
    },
  };
});

vi.mock("../acp/runtime/registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../acp/runtime/registry.js")>();
  return {
    ...actual,
    getAcpRuntimeBackend: acpRuntimeMocks.getAcpRuntimeBackend,
    requireAcpRuntimeBackend: (backendId?: string) => {
      const backend = acpRuntimeMocks.requireAcpRuntimeBackend(backendId);
      if (!backend) {
        throw new Error("missing mocked ACP backend");
      }
      return backend;
    },
  };
});

vi.mock("../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    cancelSession: acpManagerMocks.cancelSession,
    closeSession: acpManagerMocks.closeSession,
    // Asked once as the server starts; no session here waits for a stream slot.
    createSessionInputStreamGate: () => ({ check: () => ({ kind: "proceed" }) }),
  }),
}));

// What a deleted chat's own folders are and how they go is
// `agents/sandbox/chat-upload-cleanup.test.ts`; here, only when it is asked.
const chatUploadCleanupMocks = vi.hoisted(() => ({
  deleteJailedChatUploads: vi.fn(
    async (_params: {
      agentId: string;
      sessionKeys: readonly string[];
      deletedAt: number;
      isLiveAgain?: () => boolean;
    }) => {},
  ),
}));
vi.mock("../agents/sandbox/chat-upload-cleanup.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/sandbox/chat-upload-cleanup.js")>();
  return { ...actual, deleteJailedChatUploads: chatUploadCleanupMocks.deleteJailedChatUploads };
});

vi.mock("../browser/session-tab-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../browser/session-tab-registry.js")>();
  return {
    ...actual,
    closeTrackedBrowserTabsForSessions: browserSessionTabMocks.closeTrackedBrowserTabsForSessions,
  };
});

installGatewayTestHooks({ scope: "suite" });

let harness: GatewayServerHarness;
let sharedSessionStoreDir: string;
let sessionStoreCaseSeq = 0;

beforeAll(async () => {
  harness = await startGatewayServerHarness();
  sharedSessionStoreDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-sessions-"));
});

afterAll(async () => {
  await harness.close();
  await fs.rm(sharedSessionStoreDir, { recursive: true, force: true });
});

const openClient = async (opts?: Parameters<typeof connectOk>[1]) => await harness.openClient(opts);
const openInternalClient = async () => {
  const stateDir = process.env.PLAYER_ONE_STATE_DIR;
  if (!stateDir) {
    throw new Error("PLAYER_ONE_STATE_DIR is required by the gateway test harness");
  }
  return await openClient({
    client: {
      id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
      version: "test",
      platform: "node",
      mode: GATEWAY_CLIENT_MODES.BACKEND,
    },
    deviceIdentityPath: path.join(stateDir, "identity", "device.json"),
  });
};

async function createSessionStoreDir() {
  const dir = path.join(sharedSessionStoreDir, `case-${sessionStoreCaseSeq++}`);
  await fs.mkdir(dir, { recursive: true });
  const storePath = path.join(dir, "sessions.json");
  testState.sessionStorePath = storePath;
  return { dir, storePath };
}

function registerSessionCreateAgent(agentId: string) {
  testState.agentsConfig = {
    list: [{ id: "main", default: true }, { id: agentId }],
  };
}

async function writeSingleLineSession(dir: string, sessionId: string, content: string) {
  await fs.writeFile(path.join(dir, `${sessionId}.jsonl`), `${JSON.stringify({ role: "user", content })}\n`, "utf-8");
}

async function seedActiveMainSession() {
  const { dir, storePath } = await createSessionStoreDir();
  await writeSingleLineSession(dir, "sess-main", "hello");
  await writeSessionStore({
    entries: {
      main: { sessionId: "sess-main", updatedAt: Date.now() },
    },
  });
  return { dir, storePath };
}

function expectActiveRunCleanup(requesterSessionKey: string, expectedQueueKeys: string[], sessionId: string) {
  expect(sessionCleanupMocks.stopSubagentsForRequester).toHaveBeenCalledWith({
    cfg: expect.any(Object),
    requesterSessionKey,
  });
  expect(sessionCleanupMocks.clearSessionQueues).toHaveBeenCalledTimes(1);
  const clearedKeys = (sessionCleanupMocks.clearSessionQueues.mock.calls as unknown as Array<[string[]]>)[0]?.[0];
  expect(clearedKeys).toEqual(expect.arrayContaining(expectedQueueKeys));
  expect(embeddedRunMock.abortCalls).toEqual([sessionId]);
  expect(embeddedRunMock.waitCalls).toEqual([sessionId]);
}

async function getMainPreviewEntry(ws: import("ws").WebSocket) {
  const preview = await rpcReq<{
    previews: Array<{
      key: string;
      status: string;
      items: Array<{ role: string; text: string }>;
    }>;
  }>(ws, "sessions.preview", { keys: ["main"], limit: 3, maxChars: 120 });
  expect(preview.ok).toBe(true);
  const entry = preview.payload?.previews[0];
  expect(entry?.key).toBe("main");
  expect(entry?.status).toBe("ok");
  return entry;
}

describe("gateway server sessions", () => {
  beforeEach(() => {
    sessionCleanupMocks.clearSessionQueues.mockClear();
    sessionCleanupMocks.stopSubagentsForRequester.mockClear();
    bootstrapCacheMocks.clearBootstrapSnapshot.mockReset();
    sessionHookMocks.triggerInternalHook.mockClear();
    subagentLifecycleHookMocks.runSubagentEnded.mockClear();
    subagentLifecycleHookState.hasSubagentEndedHook = true;
    threadBindingMocks.unbindThreadBindingsBySessionKey.mockClear();
    acpRuntimeMocks.cancel.mockClear();
    acpRuntimeMocks.close.mockClear();
    acpRuntimeMocks.getAcpRuntimeBackend.mockReset();
    acpRuntimeMocks.getAcpRuntimeBackend.mockReturnValue(null);
    acpRuntimeMocks.requireAcpRuntimeBackend.mockReset();
    acpRuntimeMocks.requireAcpRuntimeBackend.mockImplementation((backendId?: string) =>
      acpRuntimeMocks.getAcpRuntimeBackend(backendId),
    );
    acpManagerMocks.cancelSession.mockClear();
    acpManagerMocks.closeSession.mockClear();
    browserSessionTabMocks.closeTrackedBrowserTabsForSessions.mockClear();
    browserSessionTabMocks.closeTrackedBrowserTabsForSessions.mockResolvedValue(0);
    chatUploadCleanupMocks.deleteJailedChatUploads.mockClear();
  });

  test("sessions.create stores dashboard session model and parent linkage, and creates a transcript", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    registerSessionCreateAgent("ops");
    piSdkMock.enabled = true;
    piSdkMock.models = [{ id: "gpt-test-a", name: "A", provider: "openai" }];
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-parent",
          updatedAt: Date.now(),
        },
      },
    });
    const { ws } = await openClient();

    const created = await rpcReq<{
      key?: string;
      sessionId?: string;
      entry?: {
        label?: string;
        providerOverride?: string;
        modelOverride?: string;
        parentSessionKey?: string;
        playerOneSessionVersion?: number;
      };
    }>(ws, "sessions.create", {
      agentId: "ops",
      label: "Dashboard Chat",
      model: "openai/gpt-test-a",
      parentSessionKey: "main",
    });

    expect(created.ok).toBe(true);
    expect(created.payload?.key).toMatch(/^agent:ops:dashboard:/);
    expect(created.payload?.entry?.label).toBe("Dashboard Chat");
    expect(created.payload?.entry?.providerOverride).toBe("openai");
    expect(created.payload?.entry?.modelOverride).toBe("gpt-test-a");
    expect(created.payload?.entry?.parentSessionKey).toBe("agent:main:main");
    expect(created.payload?.entry?.playerOneSessionVersion).toBe(1);
    expect(created.payload?.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    const rawStore = loadSessionStore(storePath, "test") as Record<
      string,
      {
        sessionId?: string;
        label?: string;
        providerOverride?: string;
        modelOverride?: string;
        parentSessionKey?: string;
      }
    >;
    const key = created.payload?.key as string;
    expect(rawStore[key]).toMatchObject({
      sessionId: created.payload?.sessionId,
      label: "Dashboard Chat",
      providerOverride: "openai",
      modelOverride: "gpt-test-a",
      parentSessionKey: "agent:main:main",
    });

    const transcriptPath = path.join(dir, `${created.payload?.sessionId}.jsonl`);
    const transcript = await fs.readFile(transcriptPath, "utf-8");
    const [headerLine] = transcript.trim().split(/\r?\n/, 1);
    expect(
      JSON.parse(headerLine) as {
        type?: string;
        id?: string;
        playerOneSessionVersion?: number;
      },
    ).toMatchObject({
      type: "session",
      id: created.payload?.sessionId,
      playerOneSessionVersion: 1,
    });

    ws.close();
  });

  test("sessions.create accepts an explicit key for persistent dashboard sessions", async () => {
    await createSessionStoreDir();
    registerSessionCreateAgent("ops-agent");
    const { ws } = await openClient();

    const key = "agent:ops-agent:dashboard:direct:subagent-orchestrator";
    const created = await rpcReq<{
      key?: string;
      sessionId?: string;
      entry?: {
        label?: string;
      };
    }>(ws, "sessions.create", {
      key,
      label: "Dashboard Orchestrator",
    });

    expect(created.ok).toBe(true);
    expect(created.payload?.key).toBe(key);
    expect(created.payload?.entry?.label).toBe("Dashboard Orchestrator");
    expect(created.payload?.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    ws.close();
  });

  test("sessions.create binds an existing blank catalogue identity", async () => {
    await createSessionStoreDir();
    registerSessionCreateAgent("ops-agent");
    const { ws } = await openClient();
    const key = "agent:ops-agent:dashboard:blank-catalogue";
    await recordExternalUserActivity({ sessionKey: key, agentId: "ops-agent" });
    expect(getChat(key)?.sessionId).toBe("");

    const created = await rpcReq<{ sessionId?: string }>(ws, "sessions.create", {
      key,
      agentId: "ops-agent",
      label: "Bound catalogue",
    });

    expect(created.ok).toBe(true);
    expect(created.payload?.sessionId).toBeTruthy();
    expect(getChat(key)?.sessionId).toBe(created.payload?.sessionId);

    deleteChats([key]);
    ws.close();
  });

  test("sessions.create can require an explicit key to be new", async () => {
    await createSessionStoreDir();
    registerSessionCreateAgent("researcher");
    const { ws } = await openClient();
    const key = "agent:researcher:subagent:a2a-create-only";

    const first = await rpcReq(ws, "sessions.create", {
      key,
      agentId: "researcher",
      failIfExists: true,
    });
    const duplicate = await rpcReq(ws, "sessions.create", {
      key,
      agentId: "researcher",
      failIfExists: true,
    });

    expect(first.ok).toBe(true);
    expect(duplicate.ok).toBe(false);
    expect(duplicate.error?.message).toContain("session already exists");

    ws.close();
  });

  test("sessions.create rejects an unregistered agent derived from an explicit key", async () => {
    const { storePath } = await createSessionStoreDir();
    const { ws } = await openClient();
    const key = "agent:scout:subagent:a2a-unregistered";

    const created = await rpcReq(ws, "sessions.create", { key });

    expect(created.ok).toBe(false);
    expect(created.error?.message).toContain('unknown agent id "scout"');
    expect(loadSessionStore(storePath, "test")[key]).toBeUndefined();
    expect(getChat(key)).toBeNull();

    ws.close();
  });

  test("sessions.create rejects an invalid explicit agent id without normalizing to main", async () => {
    const { storePath } = await createSessionStoreDir();
    testState.agentsConfig = { list: [{ id: "main", default: true }] };
    const { ws } = await openClient();

    const created = await rpcReq(ws, "sessions.create", { agentId: "../../" });

    expect(created.ok).toBe(false);
    expect(created.error?.message).toContain("sessions.create invalid agent id");
    expect(Object.keys(loadSessionStore(storePath, "test"))).toEqual([]);
    ws.close();
  });

  test("sessions.patch offers the operator's model or effort change to the running turn", async () => {
    await createSessionStoreDir();
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-4-5",
        },
      },
    });
    const offered: Array<{ provider: string; model: string; thinkLevel?: string }> = [];
    const cleanup = registerRunModelSwitch(["agent:main:main"], (target) => {
      offered.push(target);
      return { accepted: true };
    });
    onTestFinished(cleanup);
    const { ws } = await openClient();

    const operator = await rpcReq(ws, "sessions.patch", { key: "agent:main:main", thinkingLevel: "high" });
    expect(operator.ok).toBe(true);
    expect(offered).toHaveLength(1);
    expect(offered[0]?.thinkLevel).toBe("high");

    // The agent's own switch offers from its tool, not from here.
    const agent = await rpcReq(ws, "sessions.patch", {
      key: "agent:main:main",
      thinkingLevel: "low",
      initiatedBy: "agent",
    });
    expect(agent.ok).toBe(true);
    expect(offered).toHaveLength(1);

    // A change that is neither model nor effort moves nothing.
    await rpcReq(ws, "sessions.patch", { key: "agent:main:main", label: "Renamed" });
    expect(offered).toHaveLength(1);
    ws.close();
  });

  test("sessions.patch rejects an unregistered agent without mutating session state", async () => {
    const { storePath } = await createSessionStoreDir();
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "existing-main",
          updatedAt: 123,
          label: "Unchanged",
        },
      },
    });
    const before = loadSessionStore(storePath, "test");
    const { ws } = await openClient();
    const key = "agent:scout:subagent:a2a-unregistered-patch";

    const patched = await rpcReq(ws, "sessions.patch", {
      key,
      label: "Must not exist",
    });

    expect(patched.ok).toBe(false);
    expect(patched.error?.message).toContain('unknown agent id "scout"');
    expect(loadSessionStore(storePath, "test")).toEqual(before);
    expect(getChat(key)).toBeNull();

    ws.close();
  });

  test("sessions.create does not upgrade an existing legacy key when creating its transcript", async () => {
    const { dir } = await createSessionStoreDir();
    const key = "agent:main:dashboard:legacy-explicit";
    await writeSessionStore({
      entries: {
        [key]: { sessionId: "legacy-explicit-session", updatedAt: Date.now() },
      },
    });
    const { ws } = await openClient();

    const created = await rpcReq<{
      sessionId?: string;
      entry?: { playerOneSessionVersion?: number };
    }>(ws, "sessions.create", { key, label: "Legacy" });

    expect(created.ok).toBe(true);
    expect(created.payload?.sessionId).toBe("legacy-explicit-session");
    expect(created.payload?.entry?.playerOneSessionVersion).toBeUndefined();
    const transcript = await fs.readFile(path.join(dir, "legacy-explicit-session.jsonl"), "utf-8");
    const header = JSON.parse(transcript.trim().split(/\r?\n/, 1)[0]) as {
      playerOneSessionVersion?: number;
    };
    expect(header.playerOneSessionVersion).toBeUndefined();

    ws.close();
  });

  test("sessions.repoint removes usage support for a legacy target transcript", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const key = "agent:main:dashboard:repoint-to-legacy";
    await writeSessionStore({
      entries: {
        [key]: {
          sessionId: "supported-before-repoint",
          playerOneSessionVersion: 1,
          updatedAt: Date.now(),
          inputTokens: 30_000,
          outputTokens: 2_000,
          lastCallOutputTokens: 500,
          totalTokens: 28_000,
          totalTokensFresh: true,
          cacheRead: 20_000,
          cacheWrite: 1_000,
          estimatedCostUsd: 1.5,
          compactionCount: 3,
          memoryReminderReplyCount: 7,
        },
      },
    });
    const now = new Date().toISOString();
    importChats([
      {
        sessionKey: key,
        sessionId: "supported-before-repoint",
        agentId: "main",
        inputTokens: 30_000,
        outputTokens: 2_000,
        totalTokens: 32_000,
        lastTurnPromptTokens: 28_000,
        usageSchemaVersion: 1,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await fs.writeFile(
      path.join(dir, "legacy-target.jsonl"),
      `${JSON.stringify({ type: "session", version: 3, id: "legacy-target" })}\n`,
      "utf-8",
    );
    const { ws } = await openClient();

    const legacy = await rpcReq<{ entry?: { playerOneSessionVersion?: number } }>(ws, "sessions.repoint", {
      key,
      sessionId: "legacy-target",
    });
    expect(legacy.ok).toBe(true);
    expect(legacy.payload?.entry?.playerOneSessionVersion).toBeUndefined();
    const repointed = loadSessionStore(storePath, "test")[key];
    expect(repointed?.playerOneSessionVersion).toBeUndefined();
    expect(repointed?.inputTokens).toBeGreaterThan(28_500);
    expect(repointed?.outputTokens).toBeUndefined();
    expect(repointed?.lastCallOutputTokens).toBeUndefined();
    expect(repointed?.totalTokens).toBeUndefined();
    expect(repointed?.totalTokensFresh).toBe(false);
    expect(repointed?.cacheRead).toBeUndefined();
    expect(repointed?.cacheWrite).toBeUndefined();
    expect(repointed?.estimatedCostUsd).toBeUndefined();
    expect(repointed?.compactionCount).toBe(0);
    expect(repointed?.memoryReminderReplyCount).toBeUndefined();
    expect(getChat(key)).toMatchObject({
      sessionId: "legacy-target",
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      lastTurnPromptTokens: repointed?.inputTokens,
      contextProjectionSource: null,
      usageSchemaVersion: 0,
    });

    ws.close();
  });

  test("sessions.repoint adopts usage support from a versioned target transcript", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const key = "agent:main:dashboard:repoint-to-supported";
    await writeSessionStore({
      entries: {
        [key]: {
          sessionId: "legacy-before-repoint",
          updatedAt: Date.now(),
        },
      },
    });
    await fs.writeFile(
      path.join(dir, "supported-target.jsonl"),
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "supported-target",
        playerOneSessionVersion: 1,
      })}\n`,
      "utf-8",
    );
    const { ws } = await openClient();

    const supported = await rpcReq<{ entry?: { playerOneSessionVersion?: number } }>(ws, "sessions.repoint", {
      key,
      sessionId: "supported-target",
    });
    expect(supported.ok).toBe(true);
    expect(supported.payload?.entry?.playerOneSessionVersion).toBe(1);
    expect(loadSessionStore(storePath, "test")[key]?.playerOneSessionVersion).toBe(1);

    ws.close();
  });

  test("sessions.repoint resets accounting when the same ID changes transcript files", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const key = "agent:main:dashboard:repoint-same-id-file";
    const sessionId = "same-id-new-file";
    await fs.writeFile(
      path.join(dir, "custom-same-id.jsonl"),
      `${JSON.stringify({ type: "session", version: 3, id: sessionId })}\n`,
      "utf-8",
    );
    await fs.writeFile(
      path.join(dir, `${sessionId}.jsonl`),
      `${JSON.stringify({ type: "session", version: 3, id: sessionId })}\n`,
      "utf-8",
    );
    await writeSessionStore({
      entries: {
        [key]: {
          sessionId,
          sessionFile: "custom-same-id.jsonl",
          updatedAt: Date.now(),
          inputTokens: 100,
          outputTokens: 20,
          lastCallOutputTokens: 5,
          totalTokens: 80,
          totalTokensFresh: true,
          estimatedCostUsd: 2,
          compactionCount: 3,
          loadedTools: ["context_search"],
          loadedSkills: ["nano-loop"],
        },
      },
    });
    const now = new Date().toISOString();
    importChats([
      {
        sessionKey: key,
        sessionId,
        agentId: "main",
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        lastTurnPromptTokens: 80,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    const { ws } = await openClient();

    const result = await rpcReq(ws, "sessions.repoint", { key, sessionId });

    expect(result.ok).toBe(true);
    const repointed = loadSessionStore(storePath, "test")[key];
    expect(repointed?.sessionFile).toBeUndefined();
    expect(repointed?.totalTokens).toBeUndefined();
    expect(repointed?.totalTokensFresh).toBe(false);
    expect(repointed?.estimatedCostUsd).toBeUndefined();
    expect(repointed?.compactionCount).toBe(0);
    expect(repointed?.loadedTools).toBeUndefined();
    expect(repointed?.loadedSkills).toBeUndefined();
    expect(getChat(key)).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });

    ws.close();
  });

  test("sessions.repoint blocks admission when a skipped target is absent", async () => {
    const { storePath } = await createSessionStoreDir();
    const key = "agent:main:dashboard:repoint-missing-target";
    await writeSessionStore({
      entries: {
        [key]: {
          sessionId: "before-missing-target",
          updatedAt: Date.now(),
          totalTokens: 50,
        },
      },
    });
    const { ws } = await openClient();

    const result = await rpcReq(ws, "sessions.repoint", {
      key,
      sessionId: "missing-target",
      skipExistenceCheck: true,
    });

    expect(result.ok).toBe(true);
    expect(loadSessionStore(storePath, "test")[key]?.inputTokens).toBe(Number.MAX_SAFE_INTEGER);

    ws.close();
  });

  test("sessions.repoint cannot adopt a transcript into an unregistered agent namespace", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "ghost-adopt-target", "orphan");
    testState.agentsConfig = { list: [{ id: "main", default: true }] };
    const key = "agent:ghost:aa:adopt-target";
    const { ws } = await openClient();

    const result = await rpcReq(ws, "sessions.repoint", {
      key,
      sessionId: "ghost-adopt-target",
      create: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain('sessions.repoint unknown agent id "ghost"');
    expect(loadSessionStore(storePath, "test")[key]).toBeUndefined();
    ws.close();
  });

  test("sessions.repoint revives a legacy deleted archive for Trash view or restore", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const key = "agent:main:dashboard:legacy-trash";
    const sessionId = "legacy-trash-session";
    const livePath = path.join(dir, `${sessionId}.jsonl`);
    const archivePath = `${livePath}.deleted.20260718T120000.000Z`;
    await fs.writeFile(archivePath, '{"type":"session","version":1}\n', "utf-8");
    await writeSessionStore({
      entries: {
        "agent:main:aa:parent": {
          sessionId: "parent-session",
          updatedAt: Date.now(),
          childSessionKeys: [],
        },
      },
    });
    const { ws } = await openClient();

    const restored = await rpcReq<{
      created?: boolean;
      restoredArchive?: string;
      sessionId?: string;
      linksVerified?: boolean;
    }>(ws, "sessions.repoint", {
      key,
      sessionId,
      create: true,
      restoreDeletedArchive: true,
      spawnedBy: "agent:main:aa:parent",
    });

    expect(restored.ok).toBe(true);
    expect(restored.payload).toMatchObject({
      created: true,
      restoredArchive: archivePath,
      sessionId,
      linksVerified: true,
    });
    expect(await fs.readFile(livePath, "utf-8")).toContain('"type":"session"');
    expect(loadSessionStore(storePath, "test")[key]?.sessionId).toBe(sessionId);
    expect(loadSessionStore(storePath, "test")[key]?.spawnedBy).toBe("agent:main:aa:parent");
    expect(loadSessionStore(storePath, "test")["agent:main:aa:parent"]?.childSessionKeys).toContain(key);

    ws.close();
  });

  test("sessions.create rejects unknown parentSessionKey", async () => {
    await createSessionStoreDir();
    registerSessionCreateAgent("ops");
    const { ws } = await openClient();

    const created = await rpcReq(ws, "sessions.create", {
      agentId: "ops",
      parentSessionKey: "agent:main:missing",
    });

    expect(created.ok).toBe(false);
    expect((created.error as { message?: string } | undefined)?.message ?? "").toContain("unknown parent session");

    ws.close();
  });

  test("sessions.create can start the first agent turn from an initial task", async () => {
    await createSessionStoreDir();
    registerSessionCreateAgent("ops");
    const { ws } = await openClient();

    const created = await rpcReq<{
      key?: string;
      sessionId?: string;
      runStarted?: boolean;
      runId?: string;
      messageSeq?: number;
    }>(ws, "sessions.create", {
      agentId: "ops",
      label: "Dashboard Chat",
      task: "hello from create",
    });

    expect(created.ok).toBe(true);
    expect(created.payload?.key).toMatch(/^agent:ops:dashboard:/);
    expect(created.payload?.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(created.payload?.runStarted).toBe(true);
    expect(created.payload?.runId).toBeTruthy();
    expect(created.payload).not.toHaveProperty("messageSeq");

    ws.close();
  });

  test("sessions.list surfaces transcript usage fallbacks and parent child relationships", async () => {
    // A current Claude row with a 1M window, found by what it is; its window is the catalogue's.
    const row = realCatalogue.where(
      "an anthropic row with a 1M window",
      (candidate) => candidate.provider === "anthropic" && (candidate.contextWindow ?? 0) >= 1_000_000,
    );
    const { dir } = await createSessionStoreDir();
    testState.agentConfig = {
      models: {
        [row.ref]: {},
      },
    };
    await fs.writeFile(
      path.join(dir, "sess-parent.jsonl"),
      `${JSON.stringify({ type: "session", version: 1, id: "sess-parent" })}\n`,
      "utf-8",
    );
    await fs.writeFile(
      path.join(dir, "sess-child.jsonl"),
      [
        JSON.stringify({ type: "session", version: 1, id: "sess-child" }),
        JSON.stringify({
          message: {
            role: "assistant",
            provider: "anthropic",
            model: row.id,
            usage: {
              input: 2_000,
              output: 500,
              cacheRead: 1_000,
              cost: { total: 0.0042 },
            },
          },
        }),
        JSON.stringify({
          message: {
            role: "assistant",
            provider: "player-one",
            model: "delivery-mirror",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        }),
      ].join("\n"),
      "utf-8",
    );
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-parent",
          updatedAt: Date.now(),
        },
        "dashboard:child": {
          sessionId: "sess-child",
          updatedAt: Date.now() - 1_000,
          modelProvider: "anthropic",
          model: row.id,
          parentSessionKey: "agent:main:main",
          totalTokens: 0,
          totalTokensFresh: false,
          inputTokens: 0,
          outputTokens: 0,
          cacheRead: 0,
          cacheWrite: 0,
        },
      },
    });

    const { ws } = await openClient();
    const listed = await rpcReq<{
      sessions: Array<{
        key: string;
        parentSessionKey?: string;
        childSessions?: string[];
        totalTokens?: number;
        totalTokensFresh?: boolean;
        contextTokens?: number;
        estimatedCostUsd?: number;
      }>;
    }>(ws, "sessions.list", {});

    expect(listed.ok).toBe(true);
    const parent = listed.payload?.sessions.find((session) => session.key === "agent:main:main");
    const child = listed.payload?.sessions.find((session) => session.key === "agent:main:dashboard:child");
    expect(parent?.childSessions).toEqual(["agent:main:dashboard:child"]);
    expect(child?.parentSessionKey).toBe("agent:main:main");
    expect(child?.totalTokens).toBe(3_000);
    expect(child?.totalTokensFresh).toBe(true);
    expect(child?.contextTokens).toBe(row.row.contextWindow);
    expect(child?.estimatedCostUsd).toBe(0.0042);

    ws.close();
  });

  test("an agent's switch to a not-routable model is answered at once while its own turn holds the chat's lane", async () => {
    // mai roll 44: the refusal's system entry is written in the chat's own lane,
    // behind the running turn, and the agent's `models switch` is called from
    // inside that turn, so waiting for the entry timed the tool call out at 30 s.
    const { dir } = await createSessionStoreDir();
    const sessionId = "sess-not-routable-refusal";
    const transcriptPath = path.join(dir, `${sessionId}.jsonl`);
    await fs.writeFile(
      transcriptPath,
      `${JSON.stringify(createSessionTranscriptHeader({ sessionId, cwd: dir }))}\n`,
      "utf-8",
    );
    await writeSessionStore({
      entries: {
        main: {
          sessionId,
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-4-8",
        },
      },
    });
    const { setModelNotRoutable } = await import("../agents/routing/store.js");
    setModelNotRoutable("openai/gpt-small", true);
    const { enqueueCommandInLane } = await import("../process/command-queue.js");
    const { resolveSessionLane } = await import("../agents/pi-embedded-runner/lanes.js");
    // The running turn: the chat's lane is held until the test lets it go.
    let endTurn: () => void = () => {};
    const turn = enqueueCommandInLane(
      resolveSessionLane("agent:main:main"),
      () => new Promise<void>((resolve) => (endTurn = resolve)),
    );
    const respond = vi.fn();
    const sessionsHandlers = await getSessionsHandlers();
    const startedAt = Date.now();
    await sessionsHandlers["sessions.patch"]({
      req: {} as never,
      params: { key: "agent:main:main", model: "openai/gpt-small", initiatedBy: "agent" },
      respond,
      context: {
        broadcastToConnIds: vi.fn(),
        getSessionEventSubscriberConnIds: () => new Set(),
        loadGatewayModelCatalog: async () => [
          { id: "gpt-small", name: "GPT Small", provider: "openai", contextWindow: 128_000 },
          { id: "claude-opus-4-8", name: "Opus", provider: "anthropic", contextWindow: 200_000 },
        ],
      } as never,
      client: null,
      isWebchatConnect: () => false,
    });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(respond).toHaveBeenCalledWith(true, expect.any(Object), undefined);
    const patched = respond.mock.calls[0]?.[1] as { modelRefused?: { candidate?: string; message?: string } };
    expect(patched.modelRefused?.candidate).toBe("openai/gpt-small");
    // Agents may not ask for models outside routing until the operator says so: the operator picks it.
    expect(patched.modelRefused?.message).toContain("model picker");

    // No lock is left held for the transcript: the turn's own writer can take it.
    const lock = await acquireSessionWriteLock({ sessionFile: transcriptPath, timeoutMs: 1_000 });
    await lock.release();

    // The entry waited its turn in the lane, and lands once the turn is over.
    endTurn();
    await turn;
    await vi.waitFor(async () => {
      const lines = (await fs.readFile(transcriptPath, "utf-8")).trim().split(/\r?\n/);
      expect(lines.at(-1)).toContain("model-refused");
      expect(lines.at(-1)).toContain("model_not_routable");
    });
  });

  test("sessions.patch persists a context-fit refusal before returning", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const sessionId = "sess-model-refusal";
    const transcriptPath = path.join(dir, `${sessionId}.jsonl`);
    await fs.writeFile(
      transcriptPath,
      `${JSON.stringify(createSessionTranscriptHeader({ sessionId, cwd: dir }))}\n`,
      "utf-8",
    );
    await writeSessionStore({
      entries: {
        main: {
          sessionId,
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-opus-4-8",
          inputTokens: 455_804,
          totalTokens: 180_000,
          totalTokensFresh: true,
          // The fit check refuses only on a MEASURED thread size, which needs
          // measurement provenance in the same tokenizer family as the
          // candidate; without it resolveThreadSize reports
          // "no_measurement_provenance" and the switch is allowed through.
          usageModelProvider: "openai",
          usageModel: "gpt-small",
        },
      },
    });
    expect(loadSessionStore(storePath, "test")["agent:main:main"]?.inputTokens).toBe(455_804);
    const respond = vi.fn();
    const sessionsHandlers = await getSessionsHandlers();
    await sessionsHandlers["sessions.patch"]({
      req: {} as never,
      params: {
        key: "agent:main:main",
        model: "openai/gpt-small",
        fastMode: true,
        fastModeCostShown: true,
      },
      respond,
      context: {
        broadcastToConnIds: vi.fn(),
        getSessionEventSubscriberConnIds: () => new Set(),
        loadGatewayModelCatalog: async () => [
          {
            id: "gpt-small",
            name: "GPT Small",
            provider: "openai",
            contextWindow: 128_000,
          },
        ],
      } as never,
      client: {
        connect: { role: "operator", scopes: ["operator.admin", "operator.write"], client: { id: "player-one-ui" } },
      } as never,
      isWebchatConnect: () => false,
    });

    const patched = respond.mock.calls[0]?.[1] as
      | {
          entry?: { providerOverride?: string; modelOverride?: string };
          modelRefused?: {
            candidate?: string;
            required?: number;
            candidateContextWindow?: number;
            message?: string;
          };
        }
      | undefined;

    expect(respond).toHaveBeenCalledWith(true, expect.any(Object), undefined);
    expect(patched?.entry).toMatchObject({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-4-8",
    });
    expect(patched?.modelRefused).toMatchObject({
      candidate: "openai/gpt-small",
      required: 180_000,
      candidateContextWindow: 128_000,
    });
    const stored = loadSessionStore(storePath, "test")["agent:main:main"];
    expect(stored).toMatchObject({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-4-8",
    });
    // Fast mode turned on for the refused model isn't kept for the one the chat stays on.
    expect(stored?.fastMode).toBeUndefined();
    expect(stored?.fastModeCostShown).toBeUndefined();
    const entries = (await fs.readFile(transcriptPath, "utf-8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries.at(-1)).toMatchObject({
      type: "message",
      message: {
        role: "user",
        content: expect.stringContaining("Can't switch to `openai/gpt-small`"),
        playerOneSystem: {
          type: "model-refused",
          severity: "warn",
          rollupKey: "model-refused:openai/gpt-small",
          data: {
            candidate: "openai/gpt-small",
            required: 180_000,
            candidateContextWindow: 128_000,
          },
        },
      },
    });
  });

  test("sessions.changed mutation events include live usage metadata", async () => {
    const { dir } = await createSessionStoreDir();
    await fs.writeFile(
      path.join(dir, "sess-main.jsonl"),
      [
        JSON.stringify({ type: "session", version: 1, id: "sess-main" }),
        JSON.stringify({
          id: "msg-usage-zero",
          message: {
            role: "assistant",
            provider: "openai-codex",
            model: "gpt-5.3-codex-spark",
            usage: {
              input: 5_107,
              output: 1_827,
              cacheRead: 1_536,
              cacheWrite: 0,
              cost: { total: 0 },
            },
            timestamp: Date.now(),
          },
        }),
      ].join("\n"),
      "utf-8",
    );
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: Date.now(),
          modelProvider: "openai-codex",
          model: "gpt-5.3-codex-spark",
          contextTokens: 123_456,
          totalTokens: 0,
          totalTokensFresh: false,
        },
      },
    });

    const broadcastToConnIds = vi.fn();
    const respond = vi.fn();
    const sessionsHandlers = await getSessionsHandlers();
    await sessionsHandlers["sessions.patch"]({
      req: {} as never,
      params: {
        key: "main",
        label: "Renamed",
      },
      respond,
      context: {
        broadcastToConnIds,
        getSessionEventSubscriberConnIds: () => new Set(["conn-1"]),
        loadGatewayModelCatalog: async () => [],
      } as never,
      client: null,
      isWebchatConnect: () => false,
    });

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ ok: true, key: "agent:main:main" }),
      undefined,
    );
    expect(broadcastToConnIds).toHaveBeenCalledWith(
      "sessions.changed",
      expect.objectContaining({
        sessionKey: "agent:main:main",
        reason: "patch",
        effectiveThinkingLevel: expect.any(String),
        thinkingLevelIsOverride: false,
        totalTokens: 6_643,
        totalTokensFresh: true,
        contextTokens: 123_456,
        estimatedCostUsd: 0,
        modelProvider: "openai-codex",
        model: "gpt-5.3-codex-spark",
      }),
      new Set(["conn-1"]),
      { dropIfSlow: true },
    );
  });

  test("lists and patches session store via sessions.* RPC", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    // The listed default is the router's (no model is written in code): route one.
    seedConnectedRoutingDefaultChain([`${ROUTED_PROVIDER}/${ROUTED_MODEL}`]);
    await connectRoutedProviderForGateway();
    onTestFinished(resetModelFallbackFixture);
    const now = Date.now();
    const recent = now - 30_000;
    const stale = now - 15 * 60_000;

    await fs.writeFile(
      path.join(dir, "sess-main.jsonl"),
      `${Array.from({ length: 10 })
        .map((_, idx) => JSON.stringify({ role: "user", content: `line ${idx}` }))
        .join("\n")}\n`,
      "utf-8",
    );
    await fs.writeFile(
      path.join(dir, "sess-group.jsonl"),
      `${JSON.stringify({ role: "user", content: "group line 0" })}\n`,
      "utf-8",
    );

    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: recent,
          modelProvider: "anthropic",
          model: "claude-sonnet-4-6",
          inputTokens: 10,
          outputTokens: 20,
          lastCallOutputTokens: 5,
          thinkingLevel: "low",
          verboseLevel: "on",
          lastChannel: "whatsapp",
          lastTo: "+1555",
          lastAccountId: "work",
          lastThreadId: "1737500000.123456",
        },
        "discord:group:dev": {
          sessionId: "sess-group",
          updatedAt: stale,
          totalTokens: 50,
        },
        "agent:main:subagent:one": {
          sessionId: "sess-subagent",
          updatedAt: stale,
          spawnedBy: "agent:main:main",
        },
        global: {
          sessionId: "sess-global",
          updatedAt: now - 10_000,
        },
      },
    });

    const { ws, hello } = await openClient();
    expect((hello as { features?: { methods?: string[] } }).features?.methods).toEqual(
      expect.arrayContaining([
        "sessions.list",
        "sessions.preview",
        "sessions.patch",
        "sessions.reset",
        "sessions.delete",
      ]),
    );

    const resolvedByKey = await rpcReq<{ ok: true; key: string }>(ws, "sessions.resolve", {
      key: "main",
    });
    expect(resolvedByKey.ok).toBe(true);
    expect(resolvedByKey.payload?.key).toBe("agent:main:main");

    const resolvedBySessionId = await rpcReq<{ ok: true; key: string }>(ws, "sessions.resolve", {
      sessionId: "sess-group",
    });
    expect(resolvedBySessionId.ok).toBe(true);
    expect(resolvedBySessionId.payload?.key).toBe("agent:main:discord:group:dev");

    const list1 = await rpcReq<{
      path: string;
      defaults?: { model?: string | null; modelProvider?: string | null };
      sessions: Array<{
        key: string;
        totalTokens?: number;
        totalTokensFresh?: boolean;
        thinkingLevel?: string;
        verboseLevel?: string;
        lastAccountId?: string;
        deliveryContext?: { channel?: string; to?: string; accountId?: string };
      }>;
    }>(ws, "sessions.list", { includeGlobal: false, includeUnknown: false });

    expect(list1.ok).toBe(true);
    expect(list1.payload?.path).toBe(storePath);
    expect(list1.payload?.sessions.some((s) => s.key === "global")).toBe(false);
    expect(list1.payload?.defaults?.modelProvider).toBe(ROUTED_PROVIDER);
    const main = list1.payload?.sessions.find((s) => s.key === "agent:main:main");
    expect(main?.totalTokens).toBeUndefined();
    expect(main?.totalTokensFresh).toBe(false);
    expect(main?.thinkingLevel).toBe("low");
    expect(main?.verboseLevel).toBe("on");
    expect(main?.lastAccountId).toBe("work");
    expect(main?.deliveryContext).toEqual({
      channel: "whatsapp",
      to: "+1555",
      accountId: "work",
      threadId: "1737500000.123456",
    });

    const active = await rpcReq<{
      sessions: Array<{ key: string }>;
    }>(ws, "sessions.list", {
      includeGlobal: false,
      includeUnknown: false,
      activeMinutes: 5,
    });
    expect(active.ok).toBe(true);
    expect(active.payload?.sessions.map((s) => s.key)).toEqual(["agent:main:main"]);

    const limited = await rpcReq<{
      sessions: Array<{ key: string }>;
    }>(ws, "sessions.list", {
      includeGlobal: true,
      includeUnknown: false,
      limit: 1,
    });
    expect(limited.ok).toBe(true);
    expect(limited.payload?.sessions).toHaveLength(1);
    expect(limited.payload?.sessions[0]?.key).toBe("global");

    const patched = await rpcReq<{
      ok: true;
      key: string;
      resolved?: { thinkingLevel?: string; thinkingLevelIsOverride?: boolean };
    }>(ws, "sessions.patch", {
      key: "agent:main:main",
      thinkingLevel: "medium",
      verboseLevel: "off",
    });
    expect(patched.ok).toBe(true);
    expect(patched.payload?.ok).toBe(true);
    expect(patched.payload?.key).toBe("agent:main:main");
    expect(patched.payload?.resolved).toMatchObject({
      thinkingLevel: "medium",
      thinkingLevelIsOverride: true,
    });

    const sendPolicyPatched = await rpcReq<{
      ok: true;
      entry: { sendPolicy?: string };
    }>(ws, "sessions.patch", { key: "agent:main:main", sendPolicy: "deny" });
    expect(sendPolicyPatched.ok).toBe(true);
    expect(sendPolicyPatched.payload?.entry.sendPolicy).toBe("deny");

    const labelPatched = await rpcReq<{
      ok: true;
      entry: { label?: string };
    }>(ws, "sessions.patch", {
      key: "agent:main:subagent:one",
      label: "Briefing",
    });
    expect(labelPatched.ok).toBe(true);
    expect(labelPatched.payload?.entry.label).toBe("Briefing");

    const labelPatchedDuplicate = await rpcReq(ws, "sessions.patch", {
      key: "agent:main:discord:group:dev",
      label: "Briefing",
    });
    expect(labelPatchedDuplicate.ok).toBe(false);

    const list2 = await rpcReq<{
      sessions: Array<{
        key: string;
        thinkingLevel?: string;
        verboseLevel?: string;
        sendPolicy?: string;
        label?: string;
        displayName?: string;
      }>;
    }>(ws, "sessions.list", {});
    expect(list2.ok).toBe(true);
    const main2 = list2.payload?.sessions.find((s) => s.key === "agent:main:main");
    expect(main2?.thinkingLevel).toBe("medium");
    expect(main2?.verboseLevel).toBe("off");
    expect(main2?.sendPolicy).toBe("deny");
    const subagent = list2.payload?.sessions.find((s) => s.key === "agent:main:subagent:one");
    expect(subagent?.label).toBe("Briefing");
    expect(subagent?.displayName).toBe("Briefing");

    const clearedVerbose = await rpcReq<{ ok: true; key: string }>(ws, "sessions.patch", {
      key: "agent:main:main",
      verboseLevel: null,
    });
    expect(clearedVerbose.ok).toBe(true);

    const list3 = await rpcReq<{
      sessions: Array<{
        key: string;
        verboseLevel?: string;
      }>;
    }>(ws, "sessions.list", {});
    expect(list3.ok).toBe(true);
    const main3 = list3.payload?.sessions.find((s) => s.key === "agent:main:main");
    expect(main3?.verboseLevel).toBeUndefined();

    const listByLabel = await rpcReq<{
      sessions: Array<{ key: string }>;
    }>(ws, "sessions.list", {
      includeGlobal: false,
      includeUnknown: false,
      label: "Briefing",
    });
    expect(listByLabel.ok).toBe(true);
    expect(listByLabel.payload?.sessions.map((s) => s.key)).toEqual(["agent:main:subagent:one"]);

    const resolvedByLabel = await rpcReq<{ ok: true; key: string }>(ws, "sessions.resolve", {
      label: "Briefing",
      agentId: "main",
    });
    expect(resolvedByLabel.ok).toBe(true);
    expect(resolvedByLabel.payload?.key).toBe("agent:main:subagent:one");

    const spawnedOnly = await rpcReq<{
      sessions: Array<{ key: string }>;
    }>(ws, "sessions.list", {
      includeGlobal: true,
      includeUnknown: true,
      spawnedBy: "agent:main:main",
    });
    expect(spawnedOnly.ok).toBe(true);
    expect(spawnedOnly.payload?.sessions.map((s) => s.key)).toEqual(["agent:main:subagent:one"]);

    const spawnedPatched = await rpcReq<{
      ok: true;
      entry: { spawnedBy?: string };
    }>(ws, "sessions.patch", {
      key: "agent:main:subagent:two",
      spawnedBy: "agent:main:main",
    });
    expect(spawnedPatched.ok).toBe(true);
    expect(spawnedPatched.payload?.entry.spawnedBy).toBe("agent:main:main");

    const acpPatched = await rpcReq<{
      ok: true;
      entry: { spawnedBy?: string; spawnDepth?: number };
    }>(ws, "sessions.patch", {
      key: "agent:main:acp:child",
      spawnedBy: "agent:main:main",
      spawnDepth: 1,
    });
    expect(acpPatched.ok).toBe(false);
    expect((acpPatched.error as { message?: string } | undefined)?.message).toContain("unavailable ACP session");

    const spawnedPatchedInvalidKey = await rpcReq(ws, "sessions.patch", {
      key: "agent:main:main",
      spawnedBy: "agent:main:main",
    });
    expect(spawnedPatchedInvalidKey.ok).toBe(false);

    piSdkMock.enabled = true;
    piSdkMock.models = [{ id: "gpt-test-a", name: "A", provider: "openai" }];
    const modelPatched = await rpcReq<{
      ok: true;
      entry: {
        modelOverride?: string;
        providerOverride?: string;
        model?: string;
        modelProvider?: string;
        thinkingLevel?: string;
      };
      resolved?: {
        model?: string;
        modelProvider?: string;
        thinkingLevel?: string;
        thinkingLevelIsOverride?: boolean;
      };
    }>(ws, "sessions.patch", {
      key: "agent:main:main",
      model: "openai/gpt-test-a",
    });
    expect(modelPatched.ok).toBe(true);
    expect(modelPatched.payload?.entry.modelOverride).toBe("gpt-test-a");
    expect(modelPatched.payload?.entry.providerOverride).toBe("openai");
    expect(modelPatched.payload?.entry.model).toBeUndefined();
    expect(modelPatched.payload?.entry.modelProvider).toBeUndefined();
    expect(modelPatched.payload?.resolved?.modelProvider).toBe("openai");
    expect(modelPatched.payload?.resolved?.model).toBe("gpt-test-a");
    // The chat set its own level ("medium", above) and this patch swaps the
    // MODEL without naming a level, so the chat's level is dropped and the
    // model it just moved to decides (operator ruling, 2026-09-04: the effort
    // follows the new model's default). `gpt-test-a` is a fixture the
    // catalogue does not know and does not mark as reasoning, so its default
    // is "off". A swap that names a level keeps it; that arm is pinned in
    // sessions-patch.test.ts.
    expect(modelPatched.payload?.resolved?.thinkingLevel).toBe("off");
    expect(modelPatched.payload?.resolved?.thinkingLevelIsOverride).toBe(false);
    expect(modelPatched.payload?.entry.thinkingLevel).toBeUndefined();

    const listAfterModelPatch = await rpcReq<{
      sessions: Array<{ key: string; modelProvider?: string; model?: string }>;
    }>(ws, "sessions.list", {});
    expect(listAfterModelPatch.ok).toBe(true);
    const mainAfterModelPatch = listAfterModelPatch.payload?.sessions.find(
      (session) => session.key === "agent:main:main",
    );
    expect(mainAfterModelPatch?.modelProvider).toBe("openai");
    expect(mainAfterModelPatch?.model).toBe("gpt-test-a");
    expect(loadSessionStore(storePath, "test")["agent:main:main"]?.lastCallOutputTokens).toBe(5);

    const internal = await openInternalClient();
    const deleted = await rpcReq<{ ok: true; deleted: boolean }>(internal.ws, "sessions.delete", {
      key: "agent:main:discord:group:dev",
      internalDeleteKind: "ephemeral",
    });
    internal.ws.close();
    expect(deleted.ok).toBe(true);
    expect(deleted.payload?.deleted).toBe(true);
    const listAfterDelete = await rpcReq<{
      sessions: Array<{ key: string }>;
    }>(ws, "sessions.list", {});
    expect(listAfterDelete.ok).toBe(true);
    expect(listAfterDelete.payload?.sessions.some((s) => s.key === "agent:main:discord:group:dev")).toBe(false);
    const filesAfterDelete = await fs.readdir(dir);
    expect(filesAfterDelete.some((f) => f.startsWith("sess-group.jsonl.deleted."))).toBe(true);

    const reset = await rpcReq<{
      ok: true;
      key: string;
      entry: {
        sessionId: string;
        modelProvider?: string;
        model?: string;
        lastAccountId?: string;
        lastThreadId?: string | number;
      };
    }>(ws, "sessions.reset", { key: "agent:main:main" });
    expect(reset.ok).toBe(true);
    expect(reset.payload?.key).toBe("agent:main:main");
    expect(reset.payload?.entry.sessionId).not.toBe("sess-main");
    expect(reset.payload?.entry.modelProvider).toBe("openai");
    expect(reset.payload?.entry.model).toBe("gpt-test-a");
    expect(reset.payload?.entry.lastAccountId).toBe("work");
    expect(reset.payload?.entry.lastThreadId).toBe("1737500000.123456");
    const storeAfterReset = loadSessionStore(storePath, "test") as Record<
      string,
      { lastAccountId?: string; lastThreadId?: string | number }
    >;
    expect(storeAfterReset["agent:main:main"]?.lastAccountId).toBe("work");
    expect(storeAfterReset["agent:main:main"]?.lastThreadId).toBe("1737500000.123456");
    const filesAfterReset = await fs.readdir(dir);
    expect(filesAfterReset.some((f) => f.startsWith("sess-main.jsonl.reset."))).toBe(true);

    const badThinking = await rpcReq(ws, "sessions.patch", {
      key: "agent:main:main",
      thinkingLevel: "banana",
    });
    expect(badThinking.ok).toBe(false);
    expect((badThinking.error as { message?: unknown } | undefined)?.message ?? "").toMatch(/invalid thinkinglevel/i);

    ws.close();
  });

  test("session_group.get reverse-discovers children after the root row is gone", async () => {
    await createSessionStoreDir();
    const rootKey = "agent:main:aa:missing-group-root";
    const childKey = "agent:main:aa:late-linked-child";
    await writeSessionStore({
      entries: {
        [childKey]: {
          sessionId: "late-linked-child-session",
          updatedAt: Date.now(),
          parentSessionKey: rootKey,
        },
      },
    });

    const { ws } = await openClient();
    try {
      const response = await rpcReq<{
        rootKey: string;
        activeKey: string;
        members: Array<{
          key: string;
          sessionId?: string;
          parentKey?: string;
          parentRelation?: string;
          childKeys: string[];
        }>;
      }>(ws, "session_group.get", { key: rootKey });

      expect(response.ok).toBe(true);
      expect(response.payload).toMatchObject({
        rootKey,
        activeKey: rootKey,
        members: [
          { key: rootKey, childKeys: [childKey] },
          {
            key: childKey,
            sessionId: "late-linked-child-session",
            parentKey: rootKey,
            parentRelation: "parentSessionKey",
            childKeys: [],
          },
        ],
      });
    } finally {
      ws.close();
    }
  });

  test("sessions.preview returns transcript previews", async () => {
    const { dir } = await createSessionStoreDir();
    const sessionId = "sess-preview";
    const transcriptPath = path.join(dir, `${sessionId}.jsonl`);
    const lines = createToolSummaryPreviewTranscriptLines(sessionId);
    await fs.writeFile(transcriptPath, lines.join("\n"), "utf-8");

    await writeSessionStore({
      entries: {
        main: {
          sessionId,
          updatedAt: Date.now(),
        },
      },
    });

    const { ws } = await openClient();
    const entry = await getMainPreviewEntry(ws);
    // Tool-call turns are stripped; the preview shows only the readable exchange.
    expect(entry?.items.map((item) => item.role)).toEqual(["user", "assistant", "assistant"]);
    expect(entry?.items.some((item) => item.text.includes("call weather"))).toBe(false);

    ws.close();
  });

  test("sessions.reset recomputes model from defaults instead of stale runtime model", async () => {
    await createSessionStoreDir();
    testState.agentConfig = {
      model: {
        primary: "openai/gpt-test-a",
      },
    };
    // The default model chain lives in the DB-backed routing store now; the
    // config-only agents.defaults.model above is no longer consulted.
    seedConnectedRoutingDefaultChain([`${ROUTED_PROVIDER}/${ROUTED_MODEL}`]);
    await connectRoutedProviderForGateway();

    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-stale-model",
          updatedAt: Date.now(),
          modelProvider: "qwencode",
          model: "qwen3.5-plus-2026-02-15",
          contextTokens: 123456,
        },
      },
    });

    const { ws } = await openClient();
    const reset = await rpcReq<{
      ok: true;
      key: string;
      entry: {
        sessionId: string;
        modelProvider?: string;
        model?: string;
        contextTokens?: number;
      };
    }>(ws, "sessions.reset", { key: "main" });

    expect(reset.ok).toBe(true);
    expect(reset.payload?.key).toBe("agent:main:main");
    expect(reset.payload?.entry.sessionId).not.toBe("sess-stale-model");
    expect(reset.payload?.entry.modelProvider).toBe(ROUTED_PROVIDER);
    expect(reset.payload?.entry.model).toBe(ROUTED_MODEL);
    expect(reset.payload?.entry.contextTokens).toBeUndefined();

    ws.close();
    resetModelFallbackFixture();
  });

  // Review of arc teams, S5: `/new` mid-arc dropped the main chat's team, so
  // its next start had none and its entries lost the top team. The team
  // belongs to the position, like the label, not to the conversation.
  // And the core team it works in (teams), which a chat stays in.
  test("sessions.reset keeps the chat's arc team, role, the team it leads and the team it works in", async () => {
    await createSessionStoreDir();
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-arc-main",
          updatedAt: Date.now(),
          label: "arc1",
          arcTeam: "team-top-3f9a1c2e",
          role: "manager",
          arcTeamsLed: ["team-ui-7c41d09e"],
          team: "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d",
        },
      },
    });

    const { ws } = await openClient();
    const reset = await rpcReq<{
      ok: true;
      entry: {
        sessionId: string;
        label?: string;
        arcTeam?: string;
        role?: string;
        arcTeamsLed?: string[];
        team?: string;
      };
    }>(ws, "sessions.reset", { key: "main" });

    expect(reset.ok).toBe(true);
    expect(reset.payload?.entry).toMatchObject({
      label: "arc1",
      arcTeam: "team-top-3f9a1c2e",
      role: "manager",
      arcTeamsLed: ["team-ui-7c41d09e"],
      team: "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d",
    });
    expect(reset.payload?.entry.sessionId).not.toBe("sess-arc-main");

    ws.close();
  });

  // `teammate` start names the keys a harness reads as files; a reset starts its
  // conversation again, and the worker that holds the position keeps its keys.
  test("sessions.reset keeps the keys a harness was started with", async () => {
    await createSessionStoreDir();
    const harnessKeys = [{ itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" }];
    await writeSessionStore({
      entries: { main: { sessionId: "sess-keys-main", updatedAt: Date.now(), harnessKeys } },
    });

    const { ws } = await openClient();
    const reset = await rpcReq<{ ok: true; entry: { sessionId: string; harnessKeys?: unknown } }>(
      ws,
      "sessions.reset",
      {
        key: "main",
      },
    );

    expect(reset.ok).toBe(true);
    expect(reset.payload?.entry.harnessKeys).toEqual(harnessKeys);
    expect(reset.payload?.entry.sessionId).not.toBe("sess-keys-main");

    ws.close();
  });

  test.each([
    ["turns off a fast mode that was on", { fastMode: true, fastModeCostShown: true as const }, undefined],
    ["keeps a fast mode turned off", { fastMode: false }, false],
  ])("sessions.reset %s, in the stored chat too", async (_name, fast, kept) => {
    const { storePath } = await createSessionStoreDir();
    await writeSessionStore({ entries: { main: { sessionId: "sess-fast", updatedAt: Date.now(), ...fast } } });

    const { ws } = await openClient();
    const reset = await rpcReq<{ ok: true; entry: { sessionId: string; fastMode?: boolean } }>(ws, "sessions.reset", {
      key: "main",
    });

    expect(reset.ok).toBe(true);
    expect(reset.payload?.entry.fastMode).toBe(kept);
    const stored = Object.values(loadSessionStore(storePath, "test")).find(
      (entry) => entry.sessionId === reset.payload?.entry.sessionId,
    );
    expect(stored).toBeDefined();
    expect(stored?.fastMode).toBe(kept);
    expect(stored?.fastModeCostShown).toBeUndefined();

    ws.close();
  });

  // A harness session's MCP lists the tools its session loaded (`mcp-server/tools/session-listed-tools.ts`, lane U):
  // a reset starts the conversation again, so its list is short again, as an Arc agent's is.
  test("sessions.reset drops the tools the session loaded", async () => {
    const { storePath } = await createSessionStoreDir();
    await writeSessionStore({
      entries: { main: { sessionId: "sess-loaded", updatedAt: Date.now(), loadedTools: ["agents_list", "lock"] } },
    });

    const { ws } = await openClient();
    const reset = await rpcReq<{ ok: true; key: string; entry: { sessionId: string; loadedTools?: unknown } }>(
      ws,
      "sessions.reset",
      { key: "main" },
    );

    expect(reset.ok).toBe(true);
    expect(reset.payload?.entry.loadedTools).toBeUndefined();
    // Written so, not only answered so: the store's guard against stale writers does not bring them back.
    const stored = Object.values(loadSessionStore(storePath, "test")).find(
      (entry) => entry.sessionId === reset.payload?.entry.sessionId,
    );
    expect(stored).toBeDefined();
    expect(stored?.loadedTools).toBeUndefined();

    ws.close();
  });

  test("sessions.reset keeps who the session reports to, so a reset worker stays in its place", async () => {
    await createSessionStoreDir();
    await writeSessionStore({
      entries: {
        "agent:main:subagent:worker": {
          sessionId: "sess-arc-worker",
          updatedAt: Date.now(),
          spawnedBy: "agent:main:subagent:first-manager",
          reportsTo: "agent:main:subagent:new-manager",
          spawnDepth: 2,
          rootSessionKey: "agent:main:main",
          arcTeam: "div-b2c3",
          role: "worker",
        },
      },
    });

    const { ws } = await openClient();
    const reset = await rpcReq<{
      ok: true;
      entry: { sessionId: string; reportsTo?: string; spawnDepth?: number; rootSessionKey?: string };
    }>(ws, "sessions.reset", { key: "agent:main:subagent:worker" });

    expect(reset.ok).toBe(true);
    expect(reset.payload?.entry).toMatchObject({
      reportsTo: "agent:main:subagent:new-manager",
      spawnDepth: 2,
      rootSessionKey: "agent:main:main",
    });
    expect(reset.payload?.entry.sessionId).not.toBe("sess-arc-worker");

    ws.close();
  });

  test("sessions.patch sets a chat's compaction settings and sessions.reset keeps them", async () => {
    await createSessionStoreDir();
    await writeSessionStore({
      entries: { main: { sessionId: "sess-compaction-main", updatedAt: Date.now() } },
    });

    const { ws } = await openClient();
    const refused = await rpcReq(ws, "sessions.patch", { key: "main", compaction: { trigger: { percent: 0 } } });
    expect(refused.ok).toBe(false);

    const patched = await rpcReq<{ ok: true; entry: { compaction?: unknown } }>(ws, "sessions.patch", {
      key: "main",
      compaction: { trigger: { percent: 50 }, summary: { percent: 20 } },
    });
    expect(patched.ok).toBe(true);
    expect(patched.payload?.entry.compaction).toEqual({ trigger: { percent: 50 }, summary: { percent: 20 } });

    const reset = await rpcReq<{ ok: true; entry: { sessionId: string; compaction?: unknown } }>(ws, "sessions.reset", {
      key: "main",
    });
    expect(reset.ok).toBe(true);
    expect(reset.payload?.entry.compaction).toEqual({ trigger: { percent: 50 }, summary: { percent: 20 } });
    expect(reset.payload?.entry.sessionId).not.toBe("sess-compaction-main");

    ws.close();
  });

  test("sessions.preview resolves legacy mixed-case main alias with custom mainKey", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    testState.agentsConfig = { list: [{ id: "ops", default: true }] };
    testState.sessionConfig = { mainKey: "work" };
    const sessionId = "sess-legacy-main";
    const transcriptPath = path.join(dir, `${sessionId}.jsonl`);
    const lines = [
      JSON.stringify({ type: "session", version: 1, id: sessionId }),
      JSON.stringify({
        message: { role: "assistant", content: "Legacy alias transcript" },
      }),
    ];
    await fs.writeFile(transcriptPath, lines.join("\n"), "utf-8");
    await fs.writeFile(
      storePath,
      JSON.stringify(
        {
          "agent:ops:MAIN": {
            sessionId,
            updatedAt: Date.now(),
          },
        },
        null,
        2,
      ),
      "utf-8",
    );

    const { ws } = await openClient();
    const entry = await getMainPreviewEntry(ws);
    expect(entry?.items[0]?.text).toContain("Legacy alias transcript");

    ws.close();
  });

  test("sessions.resolve and mutators clean legacy main-alias ghost keys", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    testState.agentsConfig = { list: [{ id: "ops", default: true }] };
    testState.sessionConfig = { mainKey: "work" };
    const sessionId = "sess-alias-cleanup";
    const transcriptPath = path.join(dir, `${sessionId}.jsonl`);
    await fs.writeFile(
      transcriptPath,
      `${Array.from({ length: 8 })
        .map((_, idx) => JSON.stringify({ role: "assistant", content: `line ${idx}` }))
        .join("\n")}\n`,
      "utf-8",
    );

    const writeRawStore = async (store: Record<string, unknown>) => {
      await fs.writeFile(storePath, `${JSON.stringify(store, null, 2)}\n`, "utf-8");
    };
    const readStore = async () => loadSessionStore(storePath, "test") as Record<string, Record<string, unknown>>;

    await writeRawStore({
      "agent:ops:MAIN": { sessionId, updatedAt: Date.now() - 2_000 },
      "agent:ops:Main": { sessionId, updatedAt: Date.now() - 1_000 },
    });

    const { ws } = await openClient();

    const resolved = await rpcReq<{ ok: true; key: string }>(ws, "sessions.resolve", {
      key: "main",
    });
    expect(resolved.ok).toBe(true);
    expect(resolved.payload?.key).toBe("agent:ops:work");
    let store = await readStore();
    expect(Object.keys(store).toSorted()).toEqual(["agent:ops:work"]);

    await writeRawStore({
      ...store,
      "agent:ops:MAIN": { ...store["agent:ops:work"] },
    });
    const patched = await rpcReq<{ ok: true; key: string }>(ws, "sessions.patch", {
      key: "main",
      thinkingLevel: "medium",
    });
    expect(patched.ok).toBe(true);
    expect(patched.payload?.key).toBe("agent:ops:work");
    store = await readStore();
    expect(Object.keys(store).toSorted()).toEqual(["agent:ops:work"]);
    expect(store["agent:ops:work"]?.thinkingLevel).toBe("medium");

    await writeRawStore({
      ...store,
      "agent:ops:MAIN": { ...store["agent:ops:work"] },
    });
    const reset = await rpcReq<{ ok: true; key: string }>(ws, "sessions.reset", { key: "main" });
    expect(reset.ok).toBe(true);
    expect(reset.payload?.key).toBe("agent:ops:work");
    store = await readStore();
    expect(Object.keys(store).toSorted()).toEqual(["agent:ops:work"]);

    ws.close();
  });

  test("sessions.delete limits ephemeral cleanup to trusted non-purge callers", async () => {
    const { dir } = await createSessionStoreDir();
    await writeSessionStore({
      entries: {
        main: { sessionId: "sess-main-ephemeral-guard", updatedAt: Date.now() },
      },
    });
    const key = "agent:main:dashboard:ephemeral-guard";
    const untrusted = await openClient();
    const created = await rpcReq<{ key?: string; sessionId?: string }>(untrusted.ws, "sessions.create", {
      agentId: "main",
      key,
    });
    expect(created.ok).toBe(true);
    expect(created.payload?.key).toBe(key);
    const sessionId = created.payload?.sessionId;
    if (!sessionId) {
      throw new Error("sessions.create did not return a session id");
    }

    const forged = await rpcReq(untrusted.ws, "sessions.delete", {
      key,
      internalDeleteKind: "ephemeral",
    });
    expect(forged.ok).toBe(false);
    expect(forged.error?.message ?? "").toMatch(/trusted gateway runtime/i);
    untrusted.ws.close();

    const trusted = await openInternalClient();
    const purge = await rpcReq(trusted.ws, "sessions.delete", {
      key,
      internalDeleteKind: "ephemeral",
      purgeTranscript: true,
      sessionId,
    });
    expect(purge.ok).toBe(false);
    expect(purge.error?.message ?? "").toMatch(/cannot permanently purge/i);
    await expect(fs.stat(path.join(dir, `${sessionId}.jsonl`))).resolves.toBeDefined();
    trusted.ws.close();
  });

  test("sessions.delete rejects main and aborts active runs", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-main", "hello");
    await writeSingleLineSession(dir, "sess-active", "active");

    await writeSessionStore({
      entries: {
        main: { sessionId: "sess-main", updatedAt: Date.now() },
        "discord:group:dev": {
          sessionId: "sess-active",
          updatedAt: Date.now(),
        },
      },
    });

    embeddedRunMock.activeIds.add("sess-active");
    embeddedRunMock.waitResults.set("sess-active", true);
    expect(loadSessionStore(storePath, "test")["agent:main:discord:group:dev"]?.sessionId).toBe("sess-active");

    const { ws } = await openInternalClient();

    const mainDelete = await rpcReq(ws, "sessions.delete", { key: "main" });
    expect(mainDelete.ok).toBe(false);

    const deleted = await rpcReq<{ ok: true; deleted: boolean }>(ws, "sessions.delete", {
      key: "discord:group:dev",
      internalDeleteKind: "ephemeral",
    });
    expect(deleted.ok).toBe(true);
    expect(deleted.payload?.deleted).toBe(true);
    expectActiveRunCleanup(
      "agent:main:discord:group:dev",
      ["discord:group:dev", "agent:main:discord:group:dev", "sess-active"],
      "sess-active",
    );
    expect(browserSessionTabMocks.closeTrackedBrowserTabsForSessions).toHaveBeenCalledTimes(1);
    expect(browserSessionTabMocks.closeTrackedBrowserTabsForSessions).toHaveBeenCalledWith({
      sessionKeys: expect.arrayContaining(["discord:group:dev", "agent:main:discord:group:dev", "sess-active"]),
      onWarn: expect.any(Function),
    });
    expect(subagentLifecycleHookMocks.runSubagentEnded).toHaveBeenCalledTimes(1);
    expect(subagentLifecycleHookMocks.runSubagentEnded).toHaveBeenCalledWith(
      {
        targetSessionKey: "agent:main:discord:group:dev",
        targetKind: "acp",
        reason: "session-delete",
        sendFarewell: true,
        outcome: "deleted",
      },
      {
        childSessionKey: "agent:main:discord:group:dev",
      },
    );
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledTimes(1);
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledWith({
      targetSessionKey: "agent:main:discord:group:dev",
      targetKind: "acp",
      reason: "session-delete",
      sendFarewell: true,
    });

    ws.close();
  });

  test("sessions.delete closes ACP runtime handles before removing ACP sessions", async () => {
    const { dir } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-main", "hello");
    await writeSingleLineSession(dir, "sess-acp", "acp");

    await writeSessionStore({
      entries: {
        main: { sessionId: "sess-main", updatedAt: Date.now() },
        "discord:group:dev": {
          sessionId: "sess-acp",
          updatedAt: Date.now(),
          acp: {
            backend: "acpx",
            agent: "codex",
            runtimeSessionName: "runtime:delete",
            mode: "persistent",
            state: "idle",
            lastActivityAt: Date.now(),
          },
        },
      },
    });
    const { ws } = await openInternalClient();
    const deleted = await rpcReq<{ ok: true; deleted: boolean }>(ws, "sessions.delete", {
      key: "discord:group:dev",
      internalDeleteKind: "ephemeral",
    });
    expect(deleted.ok).toBe(true);
    expect(deleted.payload?.deleted).toBe(true);
    expect(acpManagerMocks.closeSession).toHaveBeenCalledWith({
      allowBackendUnavailable: true,
      cfg: expect.any(Object),
      requireAcpSession: false,
      reason: "session-delete",
      sessionKey: "agent:main:discord:group:dev",
    });
    expect(acpManagerMocks.cancelSession).toHaveBeenCalledWith({
      cfg: expect.any(Object),
      reason: "session-delete",
      sessionKey: "agent:main:discord:group:dev",
    });

    ws.close();
  });

  test("sessions.delete does not emit lifecycle events when nothing was deleted", async () => {
    const { dir } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-main", "hello");
    await writeSessionStore({
      entries: {
        main: { sessionId: "sess-main", updatedAt: Date.now() },
      },
    });

    const { ws } = await openInternalClient();
    const deleted = await rpcReq<{ ok: true; deleted: boolean }>(ws, "sessions.delete", {
      key: "agent:main:subagent:missing",
      internalDeleteKind: "ephemeral",
    });

    expect(deleted.ok).toBe(true);
    expect(deleted.payload?.deleted).toBe(false);
    expect(subagentLifecycleHookMocks.runSubagentEnded).not.toHaveBeenCalled();
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).not.toHaveBeenCalled();

    ws.close();
  });

  // #166: a harness start refused before its first turn was removed by this
  // delete, which left the catalogue row its spawn had written (its name and
  // project, no generation). The row then kept its starting chat out of Trash.
  test("sessions.delete ephemeral cleanup removes a never-run chat's catalogue row, and keeps one that binds a generation", async () => {
    const { dir } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-ran", "it ran");
    const neverRan = "agent:main:acp:never-run-166";
    const ran = "agent:main:acp:ran-166";
    await writeSessionStore({
      entries: {
        main: { sessionId: "sess-main", updatedAt: Date.now() },
        [ran]: { sessionId: "sess-ran", updatedAt: Date.now(), spawnedBy: "agent:main:main" },
      },
    });
    const timestamp = new Date().toISOString();
    importChats([
      {
        sessionKey: ran,
        sessionId: "sess-ran",
        agentId: "main",
        title: "Ran",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ]);

    const { ws } = await openInternalClient();
    try {
      // What the spawn does before its start is refused: the row, then its name.
      const patched = await rpcReq(ws, "sessions.patch", {
        key: neverRan,
        failIfExists: true,
        spawnedBy: "agent:main:main",
      });
      expect(patched.ok).toBe(true);
      const titled = await rpcReq(ws, "sessions.title.set", {
        sessionKey: neverRan,
        title: "Refused start",
        source: SPAWN_TITLE_SOURCE,
      });
      expect(titled.ok).toBe(true);
      expect(getChat(neverRan)).toMatchObject({ title: "Refused start", sessionId: "" });

      for (const key of [neverRan, ran]) {
        const deleted = await rpcReq<{ deleted?: boolean }>(ws, "sessions.delete", {
          key,
          internalDeleteKind: "ephemeral",
          deleteTranscript: true,
          emitLifecycleHooks: false,
        });
        expect(deleted.ok, key).toBe(true);
        expect(deleted.payload?.deleted, key).toBe(true);
      }
      expect(getChat(neverRan)).toBeNull();
      expect(getChat(ran)?.sessionId).toBe("sess-ran");
    } finally {
      deleteChats([neverRan, ran]);
      ws.close();
    }
  });

  test("sessions.delete permanently purges live and previously archived transcripts", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const sessionKey = "agent:main:discord:group:dev";
    const parentKey = "agent:main:aa:purge-parent";
    const orphanKey = "agent:main:aa:already-removed";
    const liveTimestamp = "2026-07-18T11:00:00.000Z";
    const orphanTimestamp = "2026-07-18T11:01:00.000Z";
    await writeSingleLineSession(dir, "sess-main", "hello");
    const liveTranscript = path.join(dir, "sess-purge.jsonl");
    const oldArchive = path.join(dir, "sess-purge.jsonl.deleted.2026-07-18T12-00-00.000Z");
    const orphanArchive = path.join(dir, "sess-orphan.jsonl.deleted.2026-07-18T12-01-00.000Z");
    const liveHeader = JSON.stringify({
      type: "session",
      version: 1,
      id: "sess-purge",
      timestamp: liveTimestamp,
    });
    await fs.writeFile(
      liveTranscript,
      `${liveHeader}\n${JSON.stringify({ role: "user", content: "remove me" })}\n`,
      "utf-8",
    );
    await fs.writeFile(oldArchive, `${liveHeader}\n`, "utf-8");
    await fs.writeFile(
      orphanArchive,
      `${JSON.stringify({
        type: "session",
        version: 1,
        id: "sess-orphan",
        timestamp: orphanTimestamp,
      })}\n`,
      "utf-8",
    );
    await writeSessionStore({
      entries: {
        main: { sessionId: "sess-main", updatedAt: Date.now() },
        [parentKey]: {
          sessionId: "sess-parent",
          updatedAt: Date.now(),
          childSessionKeys: [sessionKey],
        },
        [sessionKey]: {
          sessionId: "sess-purge",
          updatedAt: Date.now(),
          spawnedBy: parentKey,
        },
      },
    });

    const liveSnapshot = captureChatTrashProof({
      sessionKey,
      agentId: "main",
      currentSessionId: "sess-purge",
      storePath,
      parentKey,
      parentRelation: "spawnedBy",
    });
    const orphanSnapshot = captureChatTrashProof({
      sessionKey: orphanKey,
      agentId: "main",
      currentSessionId: "sess-orphan",
      storePath,
    });
    importChats([
      {
        sessionKey,
        sessionId: "sess-purge",
        agentId: "main",
        createdAt: liveTimestamp,
        updatedAt: liveTimestamp,
      },
    ]);
    putTrashItem({
      entityType: "chat",
      entityKey: sessionKey,
      parentKey,
      parentRelation: "spawnedBy",
      projectId: "project-one",
      title: "Purge live and archived transcripts",
      deletedAt: "2026-07-18T12:30:00.000Z",
      snapshot: liveSnapshot,
    });
    putTrashItem({
      entityType: "chat",
      entityKey: orphanKey,
      parentKey: null,
      parentRelation: null,
      projectId: "project-one",
      title: "Purge an archived transcript",
      deletedAt: "2026-07-18T12:31:00.000Z",
      snapshot: orphanSnapshot,
    });

    const { ws } = await openClient();
    try {
      const deleted = await rpcReq<{
        ok: true;
        deleted: boolean;
        purged: string[];
        storeVerified: boolean;
        purgeVerified: boolean;
        linksVerified: boolean;
        purgeOutcome: "deleted" | "already_absent" | "unverified";
      }>(ws, "sessions.delete", {
        key: sessionKey,
        purgeTranscript: true,
        sessionId: "sess-purge",
        parentKey,
        trashEntityType: "chat",
      });
      expect(deleted.ok).toBe(true);
      expect(deleted.payload?.deleted).toBe(true);
      expect(deleted.payload).toMatchObject({
        storeVerified: true,
        purgeVerified: true,
        linksVerified: true,
        purgeOutcome: "deleted",
      });
      expect(new Set(deleted.payload?.purged)).toEqual(new Set([liveTranscript, oldArchive]));
      expect(
        await fs.stat(liveTranscript).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      expect(
        await fs.stat(oldArchive).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      const store = loadSessionStore(storePath, "test") as Record<
        string,
        {
          sessionId?: string;
          childSessionKeys?: string[];
        }
      >;
      expect(store[sessionKey]).toBeUndefined();
      expect(store[parentKey]?.childSessionKeys).toEqual([]);
      // Deleted for good: the chat's own upload folders are asked to go too,
      // unless a visitor brings the key back meanwhile (asked again in their turn).
      expect(chatUploadCleanupMocks.deleteJailedChatUploads).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "main",
          sessionKeys: expect.arrayContaining([sessionKey]),
          deletedAt: expect.any(Number),
          isLiveAgain: expect.any(Function),
        }),
      );
      const cleanup = chatUploadCleanupMocks.deleteJailedChatUploads.mock.calls[0][0];
      expect(cleanup.deletedAt).toBeLessThanOrEqual(Date.now());
      expect(cleanup.isLiveAgain?.()).toBe(false);
      const afterPurge = loadSessionStore(storePath, "test");
      await writeSessionStore({
        entries: { ...afterPurge, [sessionKey]: { sessionId: "sess-recreated", updatedAt: Date.now() } },
      });
      expect(cleanup.isLiveAgain?.()).toBe(true);
      await writeSessionStore({ entries: afterPurge });

      const retried = await rpcReq<{
        ok: true;
        deleted: boolean;
        purged: string[];
        purgeOutcome: "deleted" | "already_absent" | "unverified";
      }>(ws, "sessions.delete", {
        key: orphanKey,
        purgeTranscript: true,
        sessionId: "sess-orphan",
        trashEntityType: "chat",
      });
      expect(retried.ok).toBe(true);
      expect(retried.payload?.deleted).toBe(false);
      expect(retried.payload?.purged).toEqual([orphanArchive]);
      expect(retried.payload?.purgeOutcome).toBe("deleted");
      expect(
        await fs.stat(orphanArchive).then(
          () => true,
          () => false,
        ),
      ).toBe(false);

      const alreadyAbsent = await rpcReq<{
        ok: true;
        deleted: boolean;
        purged: string[];
        purgeOutcome: "deleted" | "already_absent" | "unverified";
      }>(ws, "sessions.delete", {
        key: orphanKey,
        purgeTranscript: true,
        sessionId: "sess-orphan",
        trashEntityType: "chat",
      });
      expect(alreadyAbsent.ok).toBe(true);
      expect(alreadyAbsent.payload).toMatchObject({
        deleted: false,
        purged: [],
        purgeOutcome: "already_absent",
      });
    } finally {
      ws.close();
      deleteTrashItems("chat", [sessionKey, orphanKey]);
      deleteChats([sessionKey, orphanKey]);
    }
  });

  // #167: harness chats moved to Trash on a test instance (a Codex and a Gemini CLI chat) were refused by trash.purge
  // with "Some captured transcript data could not be proven absent". The purge was called without the step before it:
  // the Trash page deletes each chat's transcripts with sessions.delete first, and trash.purge then proves them gone.
  // These chats are shaped as harness chats are there: the store entry carries the `acp` record, and the catalogue
  // row counts the messages but names no generation.
  describe("a harness chat in Trash, deleted for good (#167)", () => {
    const HARNESS_ACP = {
      backend: "acpx",
      agent: "codex",
      runtimeSessionName: "codex-167",
      mode: "persistent",
      state: "idle",
    } as const;

    function transcriptLines(sessionId: string, reply: string): string {
      return [
        JSON.stringify({ type: "session", version: 1, id: sessionId, timestamp: "2026-11-22T14:00:00.000Z" }),
        JSON.stringify({ role: "user", content: "Reply with the word ready." }),
        JSON.stringify({ role: "assistant", content: reply }),
        "",
      ].join("\n");
    }

    /** Harness chats of the Codex agent, each with its transcript, store entry and catalogue row. */
    async function seedHarnessChats(chats: Array<{ key: string; sessionId: string }>) {
      const { dir } = await createSessionStoreDir();
      registerSessionCreateAgent("codex");
      const transcripts: Record<string, string> = {};
      const entries: Record<string, Partial<SessionEntry>> = {};
      for (const chat of chats) {
        transcripts[chat.key] = path.join(dir, `${chat.sessionId}.jsonl`);
        await fs.writeFile(transcripts[chat.key], transcriptLines(chat.sessionId, "ready"), "utf-8");
        entries[chat.key] = {
          sessionId: chat.sessionId,
          updatedAt: Date.now(),
          acp: { ...HARNESS_ACP, lastActivityAt: Date.now() },
        };
      }
      await writeSessionStore({ agentId: "codex", entries });
      for (const chat of chats) {
        sessionIndexOnMessage({
          sessionKey: chat.key,
          text: "Reply with the word ready.",
          role: "user",
          agentId: "codex",
        });
        sessionIndexOnMessage({ sessionKey: chat.key, text: "ready", role: "assistant", agentId: "codex" });
      }
      return { dir, transcripts };
    }

    const exists = async (file: string) =>
      await fs.lstat(file).then(
        () => true,
        () => false,
      );

    const A = {
      key: "agent:codex:acp:167a0000-0000-4000-8000-000000000167",
      sessionId: "167b0000-0000-4000-8000-000000000167",
    };
    const B = {
      key: "agent:codex:acp:167c0000-0000-4000-8000-000000000167",
      sessionId: "167d0000-0000-4000-8000-000000000167",
    };

    async function deleteTranscripts(ws: WebSocket, chat: { key: string; sessionId: string }) {
      return await rpcReq<{ purgeOutcome?: string; purgeVerified?: boolean }>(ws, "sessions.delete", {
        key: chat.key,
        sessionId: chat.sessionId,
        purgeTranscript: true,
        trashEntityType: "chat",
      });
    }

    async function purge(ws: WebSocket, key: string) {
      return await rpcReq<{ purged?: boolean }>(ws, "trash.purge", { type: "chat", key, verifiedSessionKeys: [key] });
    }

    test("goes the way the Trash page does it, and nothing of another harness chat goes with it", async () => {
      const { transcripts } = await seedHarnessChats([A, B]);
      const { ws } = await openClient();
      try {
        const moved = await rpcReq(ws, "trash.move", { type: "chat", key: A.key, sessionId: A.sessionId });
        expect(moved.ok, JSON.stringify(moved.error ?? moved.payload)).toBe(true);

        const deleted = await deleteTranscripts(ws, A);
        expect(deleted.ok, JSON.stringify(deleted.error ?? deleted.payload)).toBe(true);
        expect(deleted.payload).toMatchObject({ purgeOutcome: "deleted", purgeVerified: true });
        expect(await exists(transcripts[A.key])).toBe(false);

        const purged = await purge(ws, A.key);
        expect(purged.ok, JSON.stringify(purged.error ?? purged.payload)).toBe(true);
        expect(purged.payload).toMatchObject({ purged: true });
        expect(getTrashItem("chat", A.key)).toBeNull();
        expect(getChat(A.key)).toBeNull();

        // The other harness chat of the same agent: its transcript, store entry and row stay.
        expect(await fs.readFile(transcripts[B.key], "utf-8")).toContain(B.sessionId);
        expect(SessionStore.get(testState.sessionStorePath ?? "", B.key)?.sessionId).toBe(B.sessionId);
        expect(getChat(B.key)).not.toBeNull();
      } finally {
        ws.close();
        deleteTrashItems("chat", [A.key, B.key]);
        deleteChats([A.key, B.key]);
      }
    });

    test("refused before its transcripts are deleted, the purge names the chat and the step, and keeps everything", async () => {
      const { transcripts } = await seedHarnessChats([A]);
      const { ws } = await openClient();
      try {
        expect((await rpcReq(ws, "trash.move", { type: "chat", key: A.key, sessionId: A.sessionId })).ok).toBe(true);

        const refused = await purge(ws, A.key);
        expect(refused.ok).toBe(false);
        // trash.* answers a refusal as its payload: the code and the sentence.
        const said = (refused.payload ?? {}) as { error?: string; message?: string };
        expect(said.error).toBe("trash_chat_purge_unverified");
        expect(said.message).toContain("could not be proven absent");
        expect(said.message).toContain(`The transcript of ${A.key} is still there`);
        expect(said.message).toContain("purgeTranscript: true");
        expect(getTrashItem("chat", A.key)).not.toBeNull();
        expect(await exists(transcripts[A.key])).toBe(true);

        // The step it names, then the purge again: gone.
        expect((await deleteTranscripts(ws, A)).ok).toBe(true);
        expect((await purge(ws, A.key)).ok).toBe(true);
      } finally {
        ws.close();
        deleteTrashItems("chat", [A.key]);
        deleteChats([A.key]);
      }
    });

    test("removes a link swapped in for its transcript as a link, never the file it points to", async () => {
      const { dir, transcripts } = await seedHarnessChats([A]);
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), "harness-167-outside-"));
      const precious = path.join(outside, `${A.sessionId}.jsonl`);
      // Another file that reads as the same generation, out of the sessions folder.
      await fs.writeFile(precious, transcriptLines(A.sessionId, "keep me"), "utf-8");
      const { ws } = await openClient();
      try {
        expect((await rpcReq(ws, "trash.move", { type: "chat", key: A.key, sessionId: A.sessionId })).ok).toBe(true);
        await fs.rm(transcripts[A.key]);
        await fs.symlink(precious, transcripts[A.key]);

        const deleted = await deleteTranscripts(ws, A);
        expect(deleted.ok, JSON.stringify(deleted.error ?? deleted.payload)).toBe(true);
        // The link went, as a link; the file it pointed to, out of the sessions folder, stays.
        expect(await fs.readFile(precious, "utf-8")).toContain("keep me");
        expect((await fs.readdir(dir)).filter((name) => name.startsWith(A.sessionId))).toEqual([]);
        // And the Trash record goes: nothing of the chat is left in its folder.
        expect((await purge(ws, A.key)).ok).toBe(true);
        expect(await fs.readFile(precious, "utf-8")).toContain("keep me");
      } finally {
        ws.close();
        deleteTrashItems("chat", [A.key]);
        deleteChats([A.key]);
        await fs.rm(outside, { recursive: true, force: true });
      }
    });

    test("is refused while the chat is still running into the same generation, and the Trash record stays", async () => {
      const { transcripts } = await seedHarnessChats([A]);
      const { ws } = await openClient();
      try {
        expect((await rpcReq(ws, "trash.move", { type: "chat", key: A.key, sessionId: A.sessionId })).ok).toBe(true);
        expect((await deleteTranscripts(ws, A)).ok).toBe(true);
        // A turn still running writes its session back: its store entry and transcript, the same generation.
        await writeSessionStore({
          agentId: "codex",
          entries: {
            [A.key]: {
              sessionId: A.sessionId,
              updatedAt: Date.now(),
              acp: { ...HARNESS_ACP, lastActivityAt: Date.now() },
            },
          },
        });
        await fs.writeFile(transcripts[A.key], transcriptLines(A.sessionId, "still going"), "utf-8");

        const refused = await purge(ws, A.key);
        expect(refused.ok).toBe(false);
        expect(getTrashItem("chat", A.key)).not.toBeNull();
        expect(await fs.readFile(transcripts[A.key], "utf-8")).toContain("still going");
      } finally {
        ws.close();
        deleteTrashItems("chat", [A.key]);
        deleteChats([A.key]);
      }
    });
  });

  test("sessions.delete force-purges an old Trash generation without deleting a newer chat", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const sessionKey = "agent:main:aa:trash-generation-guard";
    const oldSessionId = "11111111-1111-4111-8111-111111111111";
    const newSessionId = "22222222-2222-4222-8222-222222222222";
    const oldTranscript = path.join(dir, `${oldSessionId}.jsonl`);
    const newTranscript = path.join(dir, `${newSessionId}.jsonl`);
    await fs.writeFile(
      oldTranscript,
      `${JSON.stringify({
        type: "session",
        version: 1,
        id: oldSessionId,
        timestamp: "2026-07-18T12:00:00.000Z",
      })}\n`,
      "utf-8",
    );
    const snapshot = captureChatTrashProof({
      sessionKey,
      agentId: "main",
      currentSessionId: oldSessionId,
      storePath,
    });
    await fs.writeFile(
      newTranscript,
      `${JSON.stringify({
        type: "session",
        version: 1,
        id: newSessionId,
        timestamp: "2026-07-18T13:00:00.000Z",
      })}\n`,
      "utf-8",
    );
    await writeSessionStore({
      entries: {
        [sessionKey]: { sessionId: newSessionId, updatedAt: Date.now() },
      },
    });
    importChats([
      {
        sessionKey,
        sessionId: newSessionId,
        agentId: "main",
        createdAt: "2026-07-18T13:00:00.000Z",
        updatedAt: "2026-07-18T13:00:00.000Z",
      },
    ]);
    putTrashItem({
      entityType: "chat",
      entityKey: sessionKey,
      parentKey: null,
      parentRelation: null,
      projectId: "project-one",
      title: "Old Trash generation",
      deletedAt: "2026-07-18T12:30:00.000Z",
      snapshot,
    });

    const { ws } = await openClient();
    try {
      const deleted = await rpcReq(ws, "sessions.delete", {
        key: sessionKey,
        purgeTranscript: true,
        sessionId: oldSessionId,
        trashEntityType: "chat",
      });

      expect(deleted.ok).toBe(false);
      expect(deleted.error?.message).toContain("permanent deletion was refused");
      expect((deleted.error as { details?: unknown } | undefined)?.details).toMatchObject({
        purgeOutcome: "unverified",
      });
      expect(loadSessionStore(storePath, "test")[sessionKey]?.sessionId).toBe(newSessionId);
      await expect(fs.stat(oldTranscript)).resolves.toBeDefined();
      await expect(fs.stat(newTranscript)).resolves.toBeDefined();

      const purged = await rpcReq<{
        ok: true;
        deleted: boolean;
        storeVerified: boolean;
        linksVerified: boolean;
        purgeOutcome: "deleted" | "already_absent" | "unverified";
        purgedGenerationIds: string[];
        trashSnapshotVersion: number;
        preservedCurrentGeneration: boolean;
      }>(ws, "sessions.delete", {
        key: sessionKey,
        purgeTranscript: true,
        sessionId: oldSessionId,
        trashEntityType: "chat",
        forceTrashGeneration: true,
      });
      expect(purged.ok).toBe(true);
      expect(purged.payload).toMatchObject({
        deleted: false,
        storeVerified: true,
        linksVerified: true,
        purgeOutcome: "deleted",
        purgedGenerationIds: [oldSessionId],
        trashSnapshotVersion: 1,
        preservedCurrentGeneration: true,
      });
      expect(loadSessionStore(storePath, "test")[sessionKey]?.sessionId).toBe(newSessionId);
      await expect(fs.stat(oldTranscript)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(fs.stat(newTranscript)).resolves.toBeDefined();
      // The chat lives on in its newer generation, and keeps its files.
      expect(chatUploadCleanupMocks.deleteJailedChatUploads).not.toHaveBeenCalled();
    } finally {
      ws.close();
      deleteTrashItems("chat", [sessionKey]);
      deleteChats([sessionKey]);
    }
  });

  test("sessions.delete purges a Trash tree deepest-first while its markers remain", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const parentKey = "agent:main:aa:trash-proof-parent";
    const childKey = "agent:main:aa:trash-proof-child";
    const parentSessionId = "44444444-4444-4444-8444-444444444444";
    const childSessionId = "55555555-5555-4555-8555-555555555555";
    const parentTranscript = path.join(dir, `${parentSessionId}.jsonl`);
    const childTranscript = path.join(dir, `${childSessionId}.jsonl`);
    await fs.writeFile(
      parentTranscript,
      `${JSON.stringify({
        type: "session",
        version: 1,
        id: parentSessionId,
        timestamp: "2026-07-18T12:00:00.000Z",
      })}\n`,
      "utf-8",
    );
    await fs.writeFile(
      childTranscript,
      `${JSON.stringify({
        type: "session",
        version: 1,
        id: childSessionId,
        timestamp: "2026-07-18T12:01:00.000Z",
      })}\n`,
      "utf-8",
    );
    const parentSnapshot = captureChatTrashProof({
      sessionKey: parentKey,
      agentId: "main",
      currentSessionId: parentSessionId,
      storePath,
    });
    const childSnapshot = captureChatTrashProof({
      sessionKey: childKey,
      agentId: "main",
      currentSessionId: childSessionId,
      storePath,
      parentKey,
      parentRelation: "parentSessionKey",
    });
    await writeSessionStore({
      entries: {
        [parentKey]: {
          sessionId: parentSessionId,
          updatedAt: Date.now(),
          childSessionKeys: [childKey],
        },
        [childKey]: {
          sessionId: childSessionId,
          updatedAt: Date.now(),
          parentSessionKey: parentKey,
        },
      },
    });
    importChats([
      {
        sessionKey: parentKey,
        sessionId: parentSessionId,
        agentId: "main",
        createdAt: "2026-07-18T12:00:00.000Z",
        updatedAt: "2026-07-18T12:00:00.000Z",
      },
      {
        sessionKey: childKey,
        sessionId: childSessionId,
        agentId: "main",
        createdAt: "2026-07-18T12:01:00.000Z",
        updatedAt: "2026-07-18T12:01:00.000Z",
      },
    ]);
    putTrashItem({
      entityType: "chat",
      entityKey: parentKey,
      parentKey: null,
      parentRelation: null,
      projectId: "project-one",
      title: "Parent",
      deletedAt: "2026-07-18T13:00:00.000Z",
      snapshot: parentSnapshot,
    });
    putTrashItem({
      entityType: "chat",
      entityKey: childKey,
      parentKey,
      parentRelation: "parentSessionKey",
      projectId: "project-one",
      title: "Child",
      deletedAt: "2026-07-18T13:00:00.000Z",
      snapshot: childSnapshot,
    });

    const { ws } = await openClient();
    try {
      const child = await rpcReq(ws, "sessions.delete", {
        key: childKey,
        purgeTranscript: true,
        sessionId: childSessionId,
        parentKey,
        trashEntityType: "chat",
      });
      expect(child.ok).toBe(true);
      expect(getTrashItem("chat", childKey)).not.toBeNull();

      const parent = await rpcReq(ws, "sessions.delete", {
        key: parentKey,
        purgeTranscript: true,
        sessionId: parentSessionId,
        trashEntityType: "chat",
      });
      expect(parent.ok).toBe(true);
      expect(getTrashItem("chat", parentKey)).not.toBeNull();
      expect(getTrashItem("chat", childKey)).not.toBeNull();
      await expect(fs.stat(parentTranscript)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(fs.stat(childTranscript)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      ws.close();
      deleteTrashItems("chat", [parentKey, childKey]);
      deleteChats([parentKey, childKey]);
    }
  });

  test("sessions.delete treats a verified missing transcript as already absent", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const parentKey = "agent:main:aa:missing-transcript-parent";
    const sessionKey = "agent:main:aa:missing-transcript";
    const sessionId = "33333333-3333-4333-8333-333333333333";
    const timestamp = "2026-07-18T12:00:00.000Z";
    const transcript = path.join(dir, `${sessionId}.jsonl`);
    await fs.writeFile(
      transcript,
      `${JSON.stringify({ type: "session", version: 1, id: sessionId, timestamp })}\n`,
      "utf-8",
    );
    await writeSessionStore({
      entries: {
        [parentKey]: {
          sessionId: "missing-transcript-parent",
          updatedAt: Date.now(),
          childSessionKeys: [sessionKey],
        },
        [sessionKey]: {
          sessionId,
          updatedAt: Date.now(),
          parentSessionKey: parentKey,
        },
      },
    });
    const snapshot = captureChatTrashProof({
      sessionKey,
      agentId: "main",
      currentSessionId: sessionId,
      storePath,
      parentKey,
      parentRelation: "parentSessionKey",
    });
    importChats([
      {
        sessionKey,
        sessionId,
        agentId: "main",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ]);
    putTrashItem({
      entityType: "chat",
      entityKey: sessionKey,
      parentKey,
      parentRelation: "parentSessionKey",
      projectId: "project-one",
      title: "Missing transcript",
      deletedAt: "2026-07-18T13:00:00.000Z",
      snapshot,
    });
    await fs.rm(transcript);

    const { ws } = await openClient();
    try {
      const deleted = await rpcReq<{
        ok: true;
        deleted: boolean;
        purged: string[];
        storeVerified: boolean;
        purgeVerified: boolean;
        linksVerified: boolean;
        purgeOutcome: "deleted" | "already_absent" | "unverified";
      }>(ws, "sessions.delete", {
        key: sessionKey,
        purgeTranscript: true,
        sessionId,
        parentKey,
        trashEntityType: "chat",
      });

      expect(deleted.ok).toBe(true);
      expect(deleted.payload).toMatchObject({
        deleted: true,
        purged: [],
        storeVerified: true,
        purgeVerified: true,
        linksVerified: true,
        purgeOutcome: "already_absent",
      });
      const store = loadSessionStore(storePath, "test");
      expect(store[sessionKey]).toBeUndefined();
      expect(store[parentKey]?.childSessionKeys).toEqual([]);
    } finally {
      ws.close();
      deleteTrashItems("chat", [sessionKey]);
      deleteChats([sessionKey]);
    }
  });

  test("sessions.delete force mode ignores a child backlink with no child identity", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const sessionKey = "agent:main:aa:stale-child-backlink";
    const sessionId = "77777777-7777-4777-8777-777777777777";
    const staleChildKey = "agent:claude:acp:missing-child";
    const timestamp = "2026-07-18T12:00:00.000Z";
    const transcript = path.join(dir, `${sessionId}.jsonl`);
    await fs.writeFile(
      transcript,
      `${JSON.stringify({ type: "session", version: 1, id: sessionId, timestamp })}\n`,
      "utf-8",
    );
    await writeSessionStore({
      entries: {
        [sessionKey]: {
          sessionId,
          updatedAt: Date.now(),
          childSessionKeys: [staleChildKey],
        },
      },
    });
    const snapshot = captureChatTrashProof({
      sessionKey,
      agentId: "main",
      currentSessionId: sessionId,
      storePath,
    });
    importChats([
      {
        sessionKey,
        sessionId,
        agentId: "main",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ]);
    putTrashItem({
      entityType: "chat",
      entityKey: sessionKey,
      parentKey: null,
      parentRelation: null,
      projectId: "project-one",
      title: "Missing transcript and stale child backlink",
      deletedAt: "2026-07-18T13:00:00.000Z",
      snapshot,
    });
    await fs.rm(transcript);

    const { ws } = await openClient();
    try {
      const guarded = await rpcReq(ws, "sessions.delete", {
        key: sessionKey,
        purgeTranscript: true,
        sessionId,
        trashEntityType: "chat",
      });
      expect(guarded.ok).toBe(false);
      expect(guarded.error?.message).toContain("Linked child chats must be permanently deleted first");

      const forced = await rpcReq<{
        ok: true;
        deleted: boolean;
        storeVerified: boolean;
        purgeVerified: boolean;
        linksVerified: boolean;
        purgeOutcome: "deleted" | "already_absent" | "unverified";
      }>(ws, "sessions.delete", {
        key: sessionKey,
        purgeTranscript: true,
        sessionId,
        trashEntityType: "chat",
        forceTrashGeneration: true,
      });

      expect(forced.ok).toBe(true);
      expect(forced.payload).toMatchObject({
        deleted: true,
        storeVerified: true,
        purgeVerified: true,
        linksVerified: true,
        purgeOutcome: "already_absent",
      });
      expect(loadSessionStore(storePath, "test")[sessionKey]).toBeUndefined();
    } finally {
      ws.close();
      deleteTrashItems("chat", [sessionKey]);
      deleteChats([sessionKey]);
    }
  });

  test("sessions.delete refuses permanent parent deletion while linked children remain", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-main", "hello");
    const parentKey = "agent:main:aa:guard-parent";
    const childKey = "agent:main:subagent:guard-child";
    const parentTimestamp = "2026-07-18T12:00:00.000Z";
    const childTimestamp = "2026-07-18T12:01:00.000Z";
    await fs.writeFile(
      path.join(dir, "sess-parent.jsonl"),
      `${JSON.stringify({
        type: "session",
        version: 1,
        id: "sess-parent",
        timestamp: parentTimestamp,
      })}\n`,
      "utf-8",
    );
    await fs.writeFile(
      path.join(dir, "sess-child.jsonl"),
      `${JSON.stringify({
        type: "session",
        version: 1,
        id: "sess-child",
        timestamp: childTimestamp,
      })}\n`,
      "utf-8",
    );
    await writeSessionStore({
      entries: {
        main: { sessionId: "sess-main", updatedAt: Date.now() },
        [parentKey]: {
          sessionId: "sess-parent",
          updatedAt: Date.now(),
          childSessionKeys: [childKey],
        },
        [childKey]: {
          sessionId: "sess-child",
          updatedAt: Date.now(),
          spawnedBy: parentKey,
        },
      },
    });
    const parentSnapshot = captureChatTrashProof({
      sessionKey: parentKey,
      agentId: "main",
      currentSessionId: "sess-parent",
      storePath,
    });
    const childSnapshot = captureChatTrashProof({
      sessionKey: childKey,
      agentId: "main",
      currentSessionId: "sess-child",
      storePath,
      parentKey,
      parentRelation: "spawnedBy",
    });
    importChats([
      {
        sessionKey: parentKey,
        sessionId: "sess-parent",
        agentId: "main",
        createdAt: parentTimestamp,
        updatedAt: parentTimestamp,
      },
      {
        sessionKey: childKey,
        sessionId: "sess-child",
        agentId: "main",
        createdAt: childTimestamp,
        updatedAt: childTimestamp,
      },
    ]);
    putTrashItem({
      entityType: "chat",
      entityKey: parentKey,
      parentKey: null,
      parentRelation: null,
      projectId: "project-one",
      title: "Parent with child",
      deletedAt: "2026-07-18T13:00:00.000Z",
      snapshot: parentSnapshot,
    });
    putTrashItem({
      entityType: "chat",
      entityKey: childKey,
      parentKey,
      parentRelation: "spawnedBy",
      projectId: "project-one",
      title: "Linked child",
      deletedAt: "2026-07-18T13:00:00.000Z",
      snapshot: childSnapshot,
    });

    const { ws } = await openClient();
    try {
      const deleted = await rpcReq(ws, "sessions.delete", {
        key: parentKey,
        purgeTranscript: true,
        sessionId: "sess-parent",
        trashEntityType: "chat",
      });

      expect(deleted.ok).toBe(false);
      expect(deleted.error?.message).toContain("Linked child chats must be permanently deleted first");
      expect(loadSessionStore(storePath, "test")[parentKey]).toBeDefined();
      expect(loadSessionStore(storePath, "test")[childKey]).toBeDefined();
      await expect(fs.stat(path.join(dir, "sess-parent.jsonl"))).resolves.toBeDefined();
      await expect(fs.stat(path.join(dir, "sess-child.jsonl"))).resolves.toBeDefined();
    } finally {
      ws.close();
      deleteTrashItems("chat", [parentKey, childKey]);
      deleteChats([parentKey, childKey]);
    }
  });

  test("sessions.delete emits subagent targetKind for subagent sessions", async () => {
    const { dir } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-subagent", "hello");
    await writeSessionStore({
      entries: {
        "agent:main:subagent:worker": {
          sessionId: "sess-subagent",
          updatedAt: Date.now(),
        },
      },
    });

    const { ws } = await openInternalClient();
    const deleted = await rpcReq<{ ok: true; deleted: boolean }>(ws, "sessions.delete", {
      key: "agent:main:subagent:worker",
      internalDeleteKind: "ephemeral",
    });
    expect(deleted.ok).toBe(true);
    expect(deleted.payload?.deleted).toBe(true);
    expect(subagentLifecycleHookMocks.runSubagentEnded).toHaveBeenCalledTimes(1);
    const event = (subagentLifecycleHookMocks.runSubagentEnded.mock.calls as unknown[][])[0]?.[0] as
      | {
          targetKind?: string;
          targetSessionKey?: string;
          reason?: string;
          outcome?: string;
        }
      | undefined;
    expect(event).toMatchObject({
      targetSessionKey: "agent:main:subagent:worker",
      targetKind: "subagent",
      reason: "session-delete",
      outcome: "deleted",
    });
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledTimes(1);
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledWith({
      targetSessionKey: "agent:main:subagent:worker",
      targetKind: "subagent",
      reason: "session-delete",
      sendFarewell: true,
    });

    ws.close();
  });

  test("sessions.delete can skip lifecycle hooks while still unbinding thread bindings", async () => {
    const { dir } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-subagent", "hello");
    await writeSessionStore({
      entries: {
        "agent:main:subagent:worker": {
          sessionId: "sess-subagent",
          updatedAt: Date.now(),
        },
      },
    });

    const { ws } = await openInternalClient();
    const deleted = await rpcReq<{ ok: true; deleted: boolean }>(ws, "sessions.delete", {
      key: "agent:main:subagent:worker",
      emitLifecycleHooks: false,
      internalDeleteKind: "ephemeral",
    });
    expect(deleted.ok).toBe(true);
    expect(deleted.payload?.deleted).toBe(true);
    expect(subagentLifecycleHookMocks.runSubagentEnded).not.toHaveBeenCalled();
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledTimes(1);
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledWith({
      targetSessionKey: "agent:main:subagent:worker",
      targetKind: "subagent",
      reason: "session-delete",
      sendFarewell: true,
    });

    ws.close();
  });

  test("sessions.delete directly unbinds thread bindings when hooks are unavailable", async () => {
    const { dir } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-subagent", "hello");
    await writeSessionStore({
      entries: {
        "agent:main:subagent:worker": {
          sessionId: "sess-subagent",
          updatedAt: Date.now(),
        },
      },
    });
    subagentLifecycleHookState.hasSubagentEndedHook = false;

    const { ws } = await openInternalClient();
    const deleted = await rpcReq<{ ok: true; deleted: boolean }>(ws, "sessions.delete", {
      key: "agent:main:subagent:worker",
      internalDeleteKind: "ephemeral",
    });
    expect(deleted.ok).toBe(true);
    expect(subagentLifecycleHookMocks.runSubagentEnded).not.toHaveBeenCalled();
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledTimes(1);
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledWith({
      targetSessionKey: "agent:main:subagent:worker",
      targetKind: "subagent",
      reason: "session-delete",
      sendFarewell: true,
    });

    ws.close();
  });

  test("sessions.reset aborts active runs and clears queues", async () => {
    await seedActiveMainSession();
    const waitCallCountAtSnapshotClear: number[] = [];
    bootstrapCacheMocks.clearBootstrapSnapshot.mockImplementation(() => {
      waitCallCountAtSnapshotClear.push(embeddedRunMock.waitCalls.length);
    });

    embeddedRunMock.activeIds.add("sess-main");
    embeddedRunMock.waitResults.set("sess-main", true);

    const { ws } = await openClient();

    const reset = await rpcReq<{
      ok: true;
      key: string;
      entry: { sessionId: string };
    }>(ws, "sessions.reset", {
      key: "main",
    });
    expect(reset.ok).toBe(true);
    expect(reset.payload?.key).toBe("agent:main:main");
    expect(reset.payload?.entry.sessionId).not.toBe("sess-main");
    expectActiveRunCleanup("agent:main:main", ["main", "agent:main:main", "sess-main"], "sess-main");
    expect(waitCallCountAtSnapshotClear).toEqual([1]);
    expect(browserSessionTabMocks.closeTrackedBrowserTabsForSessions).toHaveBeenCalledTimes(1);
    expect(browserSessionTabMocks.closeTrackedBrowserTabsForSessions).toHaveBeenCalledWith({
      sessionKeys: expect.arrayContaining(["main", "agent:main:main", "sess-main"]),
      onWarn: expect.any(Function),
    });
    expect(subagentLifecycleHookMocks.runSubagentEnded).toHaveBeenCalledTimes(1);
    expect(subagentLifecycleHookMocks.runSubagentEnded).toHaveBeenCalledWith(
      {
        targetSessionKey: "agent:main:main",
        targetKind: "acp",
        reason: "session-reset",
        sendFarewell: true,
        outcome: "reset",
      },
      {
        childSessionKey: "agent:main:main",
      },
    );
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledTimes(1);
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledWith({
      targetSessionKey: "agent:main:main",
      targetKind: "acp",
      reason: "session-reset",
      sendFarewell: true,
    });

    ws.close();
  });

  test("passthrough reset moves the exact catalogue generation", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const sessionKey = "agent:passthrough:openai:reset-bound";
    const oldSessionId = "passthrough-reset-old";
    await writeSingleLineSession(dir, oldSessionId, "old passthrough turn");
    await writeSessionStore({
      storePath,
      agentId: "passthrough",
      entries: {
        [sessionKey]: { sessionId: oldSessionId, updatedAt: Date.now() },
      },
    });
    const updatedAt = "2026-08-13T00:00:00.000Z";
    importChats([
      {
        sessionKey,
        sessionId: oldSessionId,
        agentId: "passthrough",
        title: "Keep passthrough reset metadata",
        createdAt: updatedAt,
        updatedAt,
      },
    ]);

    const reset = await performGatewaySessionReset({
      key: sessionKey,
      reason: "reset",
      commandSource: "test",
    });

    expect(reset.ok).toBe(true);
    if (!reset.ok) {
      return;
    }
    expect(reset.entry.sessionId).not.toBe(oldSessionId);
    expect(getChat(sessionKey)).toMatchObject({
      sessionId: reset.entry.sessionId,
      agentId: "passthrough",
      title: "Keep passthrough reset metadata",
      updatedAt,
    });
    expect(loadSessionStore(storePath, "test")[sessionKey]?.sessionId).toBe(reset.entry.sessionId);
    expect((await fs.readdir(dir)).some((name) => name.startsWith(`${oldSessionId}.jsonl.reset.`))).toBe(true);
  });

  test("passthrough reset tolerates a catalogue row missing before preflight", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const sessionKey = "agent:passthrough:openai:reset-preexisting-missing";
    const oldSessionId = "passthrough-reset-without-catalogue";
    await writeSingleLineSession(dir, oldSessionId, "old uncatalogued passthrough turn");
    await writeSessionStore({
      storePath,
      agentId: "passthrough",
      entries: {
        [sessionKey]: { sessionId: oldSessionId, updatedAt: Date.now() },
      },
    });

    const reset = await performGatewaySessionReset({
      key: sessionKey,
      reason: "reset",
      commandSource: "test",
    });

    expect(reset.ok).toBe(true);
    if (!reset.ok) {
      return;
    }
    expect(reset.entry.sessionId).not.toBe(oldSessionId);
    expect(loadSessionStore(storePath, "test")[sessionKey]?.sessionId).toBe(reset.entry.sessionId);
    expect(getChat(sessionKey)).toBeNull();
    expect((await fs.readdir(dir)).some((name) => name.startsWith(`${oldSessionId}.jsonl.reset.`))).toBe(true);
  });

  test("passthrough reset rolls back runtime when catalogue has another generation", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const sessionKey = "agent:passthrough:openai:reset-conflict";
    const oldSessionId = "passthrough-reset-runtime";
    const competingSessionId = "passthrough-reset-catalogue";
    await writeSingleLineSession(dir, oldSessionId, "keep this passthrough turn");
    await writeSessionStore({
      storePath,
      agentId: "passthrough",
      entries: {
        [sessionKey]: { sessionId: oldSessionId, updatedAt: Date.now() },
      },
    });
    const updatedAt = new Date().toISOString();
    importChats([
      {
        sessionKey,
        sessionId: competingSessionId,
        agentId: "passthrough",
        createdAt: updatedAt,
        updatedAt,
      },
    ]);

    const reset = await performGatewaySessionReset({
      key: sessionKey,
      reason: "reset",
      commandSource: "test",
    });

    expect(reset.ok).toBe(false);
    expect(loadSessionStore(storePath, "test")[sessionKey]?.sessionId).toBe(oldSessionId);
    expect(getChat(sessionKey)?.sessionId).toBe(competingSessionId);
    expect(await fs.readFile(path.join(dir, `${oldSessionId}.jsonl`), "utf8")).toContain("keep this passthrough turn");
    expect((await fs.readdir(dir)).some((name) => name.startsWith(`${oldSessionId}.jsonl.reset.`))).toBe(false);
    expect(sessionHookMocks.triggerInternalHook).not.toHaveBeenCalled();
    expect(sessionCleanupMocks.clearSessionQueues).not.toHaveBeenCalled();
    expect(sessionCleanupMocks.stopSubagentsForRequester).not.toHaveBeenCalled();
    expect(bootstrapCacheMocks.clearBootstrapSnapshot).not.toHaveBeenCalled();
    expect(browserSessionTabMocks.closeTrackedBrowserTabsForSessions).not.toHaveBeenCalled();
  });

  test("passthrough reset treats a post-preflight missing catalogue row as deletion", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const sessionKey = "agent:passthrough:openai:reset-deleted-during-hook";
    const oldSessionId = "passthrough-reset-before-delete";
    await writeSingleLineSession(dir, oldSessionId, "keep this deleted-race turn");
    await writeSessionStore({
      storePath,
      agentId: "passthrough",
      entries: {
        [sessionKey]: { sessionId: oldSessionId, updatedAt: Date.now() },
      },
    });
    const updatedAt = new Date().toISOString();
    importChats([
      {
        sessionKey,
        sessionId: oldSessionId,
        agentId: "passthrough",
        createdAt: updatedAt,
        updatedAt,
      },
    ]);
    sessionHookMocks.triggerInternalHook.mockImplementationOnce(async () => {
      deleteChats([sessionKey]);
    });

    const reset = await performGatewaySessionReset({
      key: sessionKey,
      reason: "reset",
      commandSource: "test",
    });

    expect(reset.ok).toBe(false);
    expect(loadSessionStore(storePath, "test")[sessionKey]?.sessionId).toBe(oldSessionId);
    expect(getChat(sessionKey)).toBeNull();
    expect(await fs.readFile(path.join(dir, `${oldSessionId}.jsonl`), "utf8")).toContain("keep this deleted-race turn");
    expect((await fs.readdir(dir)).some((name) => name.startsWith(`${oldSessionId}.jsonl.reset.`))).toBe(false);
  });

  test("passthrough reset refuses a transcript refresh after its Store preflight", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const sessionKey = "agent:passthrough:openai:reset-refreshed-after-preflight";
    const sessionId = "passthrough-reset-before-refresh";
    const refreshedSessionFile = path.join(dir, "passthrough-refreshed.jsonl");
    await writeSingleLineSession(dir, sessionId, "keep the original generation");
    await fs.writeFile(refreshedSessionFile, "refreshed transcript\n", "utf8");
    await writeSessionStore({
      storePath,
      agentId: "passthrough",
      entries: { [sessionKey]: { sessionId, updatedAt: 1 } },
    });
    const updatedAt = new Date().toISOString();
    importChats([
      {
        sessionKey,
        sessionId,
        agentId: "passthrough",
        createdAt: updatedAt,
        updatedAt,
      },
    ]);
    browserSessionTabMocks.closeTrackedBrowserTabsForSessions.mockImplementationOnce(async () => {
      await SessionStore.update(storePath, sessionKey, async () => ({
        sessionFile: refreshedSessionFile,
      }));
      return 0;
    });

    const reset = await performGatewaySessionReset({
      key: sessionKey,
      reason: "reset",
      commandSource: "test",
    });

    expect(reset.ok).toBe(false);
    if (reset.ok) {
      return;
    }
    expect(reset.error.code).toBe("UNAVAILABLE");
    expect(loadSessionStore(storePath, "test")[sessionKey]).toMatchObject({
      sessionId,
      sessionFile: refreshedSessionFile,
    });
    expect(getChat(sessionKey)?.sessionId).toBe(sessionId);
    expect(await fs.readFile(path.join(dir, `${sessionId}.jsonl`), "utf8")).toContain("keep the original generation");
    expect(await fs.readFile(refreshedSessionFile, "utf8")).toContain("refreshed transcript");
    expect((await fs.readdir(dir)).some((name) => name.includes(".reset."))).toBe(false);
  });

  test("passthrough reset never transitions or archives a generation replaced during cleanup", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const sessionKey = "agent:passthrough:openai:reset-replaced-during-cleanup";
    const oldSessionId = "passthrough-reset-before-replacement";
    const replacementSessionId = "passthrough-reset-live-replacement";
    const replacementSessionFile = path.join(dir, `${replacementSessionId}.jsonl`);
    await writeSingleLineSession(dir, oldSessionId, "keep the old generation too");
    await writeSingleLineSession(dir, replacementSessionId, "live replacement generation");
    await writeSessionStore({
      storePath,
      agentId: "passthrough",
      entries: { [sessionKey]: { sessionId: oldSessionId, updatedAt: 1 } },
    });
    const updatedAt = new Date().toISOString();
    importChats([
      {
        sessionKey,
        sessionId: oldSessionId,
        agentId: "passthrough",
        createdAt: updatedAt,
        updatedAt,
      },
    ]);
    browserSessionTabMocks.closeTrackedBrowserTabsForSessions.mockImplementationOnce(async () => {
      await SessionStore.update(storePath, sessionKey, async () => ({
        sessionId: replacementSessionId,
        sessionFile: replacementSessionFile,
      }));
      expect(
        transitionChatSessionIdentity({
          sessionKey,
          expectedSessionId: oldSessionId,
          nextSessionId: replacementSessionId,
          agentId: "passthrough",
        }),
      ).toBe("transitioned");
      return 0;
    });

    const reset = await performGatewaySessionReset({
      key: sessionKey,
      reason: "reset",
      commandSource: "test",
    });

    expect(reset.ok).toBe(false);
    if (reset.ok) {
      return;
    }
    expect(reset.error.code).toBe("UNAVAILABLE");
    expect(loadSessionStore(storePath, "test")[sessionKey]).toMatchObject({
      sessionId: replacementSessionId,
      sessionFile: replacementSessionFile,
    });
    expect(getChat(sessionKey)?.sessionId).toBe(replacementSessionId);
    expect(await fs.readFile(replacementSessionFile, "utf8")).toContain("live replacement generation");
    expect(await fs.readFile(path.join(dir, `${oldSessionId}.jsonl`), "utf8")).toContain("keep the old generation too");
    expect((await fs.readdir(dir)).some((name) => name.includes(".reset."))).toBe(false);
  });

  test("passthrough reset waits through the guard-to-active-run registration window", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    const sessionKey = "agent:passthrough:openai:reset-pending-registration";
    const sessionId = "passthrough-reset-pending-run";
    const transcriptPath = path.join(dir, `${sessionId}.jsonl`);
    await writeSingleLineSession(dir, sessionId, "pending attempt owns this transcript");
    await writeSessionStore({
      storePath,
      agentId: "passthrough",
      entries: { [sessionKey]: { sessionId, updatedAt: 1 } },
    });
    const updatedAt = new Date().toISOString();
    importChats([
      {
        sessionKey,
        sessionId,
        agentId: "passthrough",
        createdAt: updatedAt,
        updatedAt,
      },
    ]);
    const pendingAttemptLock = await acquireSessionWriteLock({
      sessionFile: transcriptPath,
    });
    let resetSettled = false;

    try {
      const resetPromise = performGatewaySessionReset({
        key: sessionKey,
        reason: "reset",
        commandSource: "test",
      }).finally(() => {
        resetSettled = true;
      });

      await vi.waitFor(() => {
        expect(browserSessionTabMocks.closeTrackedBrowserTabsForSessions).toHaveBeenCalled();
      });
      embeddedRunMock.activeIds.add(sessionId);
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      expect(resetSettled).toBe(false);
      expect(await fs.readFile(transcriptPath, "utf8")).toContain("pending attempt owns this transcript");
      expect((await fs.readdir(dir)).some((name) => name.includes(".reset."))).toBe(false);

      embeddedRunMock.activeIds.delete(sessionId);
      await pendingAttemptLock.release();
      const reset = await resetPromise;
      expect(reset.ok).toBe(true);
      expect((await fs.readdir(dir)).some((name) => name.startsWith(`${sessionId}.jsonl.reset.`))).toBe(true);
    } finally {
      embeddedRunMock.activeIds.delete(sessionId);
      await pendingAttemptLock.release();
    }
  });

  test("sessions.reset closes ACP runtime handles for ACP sessions", async () => {
    const { dir } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-main", "hello");

    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: Date.now(),
          acp: {
            backend: "acpx",
            agent: "codex",
            runtimeSessionName: "runtime:reset",
            mode: "persistent",
            state: "idle",
            lastActivityAt: Date.now(),
          },
        },
      },
    });
    const { ws } = await openClient();
    const reset = await rpcReq<{ ok: true; key: string }>(ws, "sessions.reset", {
      key: "main",
    });
    expect(reset.ok).toBe(true);
    expect(acpManagerMocks.closeSession).toHaveBeenCalledWith({
      allowBackendUnavailable: true,
      cfg: expect.any(Object),
      requireAcpSession: false,
      reason: "session-reset",
      sessionKey: "agent:main:main",
    });

    ws.close();
  });

  test("sessions.reset does not emit lifecycle events when key does not exist", async () => {
    const { dir } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-main", "hello");
    await writeSessionStore({
      entries: {
        main: { sessionId: "sess-main", updatedAt: Date.now() },
      },
    });

    const { ws } = await openClient();
    const reset = await rpcReq<{
      ok: true;
      key: string;
      entry: { sessionId: string };
    }>(ws, "sessions.reset", {
      key: "agent:main:subagent:missing",
    });

    expect(reset.ok).toBe(true);
    expect(subagentLifecycleHookMocks.runSubagentEnded).not.toHaveBeenCalled();
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).not.toHaveBeenCalled();

    ws.close();
  });

  test("sessions.reset cannot materialise an unregistered agent namespace", async () => {
    const { storePath } = await createSessionStoreDir();
    testState.agentsConfig = { list: [{ id: "main", default: true }] };
    const key = "agent:ghost:subagent:reset-target";
    const { ws } = await openClient();

    const reset = await rpcReq(ws, "sessions.reset", { key });

    expect(reset.ok).toBe(false);
    expect(reset.error?.message).toContain('sessions.reset unknown agent id "ghost"');
    expect(loadSessionStore(storePath, "test")[key]).toBeUndefined();
    ws.close();
  });

  test("sessions.reset preserves subagent capability routing scope", async () => {
    const { dir } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-capability", "hello");
    await writeSessionStore({
      entries: {
        "agent:main:subagent:capability": {
          sessionId: "sess-capability",
          updatedAt: Date.now(),
          subagentRoutingScope: "reasoning",
        },
      },
    });

    const { ws } = await openClient();
    const reset = await rpcReq<{
      ok: true;
      key: string;
      entry: { sessionId: string; subagentRoutingScope?: string };
    }>(ws, "sessions.reset", {
      key: "agent:main:subagent:capability",
    });

    expect(reset.ok).toBe(true);
    expect(reset.payload?.entry.sessionId).not.toBe("sess-capability");
    expect(reset.payload?.entry.subagentRoutingScope).toBe("reasoning");
    ws.close();
  });

  test("sessions.reset emits subagent targetKind for subagent sessions", async () => {
    const { dir } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-subagent", "hello");
    await writeSessionStore({
      entries: {
        "agent:main:subagent:worker": {
          sessionId: "sess-subagent",
          updatedAt: Date.now(),
        },
      },
    });

    const { ws } = await openClient();
    const reset = await rpcReq<{
      ok: true;
      key: string;
      entry: { sessionId: string };
    }>(ws, "sessions.reset", {
      key: "agent:main:subagent:worker",
    });
    expect(reset.ok).toBe(true);
    expect(reset.payload?.key).toBe("agent:main:subagent:worker");
    expect(reset.payload?.entry.sessionId).not.toBe("sess-subagent");
    expect(subagentLifecycleHookMocks.runSubagentEnded).toHaveBeenCalledTimes(1);
    const event = (subagentLifecycleHookMocks.runSubagentEnded.mock.calls as unknown[][])[0]?.[0] as
      | {
          targetKind?: string;
          targetSessionKey?: string;
          reason?: string;
          outcome?: string;
        }
      | undefined;
    expect(event).toMatchObject({
      targetSessionKey: "agent:main:subagent:worker",
      targetKind: "subagent",
      reason: "session-reset",
      outcome: "reset",
    });
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledTimes(1);
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledWith({
      targetSessionKey: "agent:main:subagent:worker",
      targetKind: "subagent",
      reason: "session-reset",
      sendFarewell: true,
    });

    ws.close();
  });

  test("sessions.reset directly unbinds thread bindings when hooks are unavailable", async () => {
    const { dir } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-main", "hello");
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: Date.now(),
        },
      },
    });
    subagentLifecycleHookState.hasSubagentEndedHook = false;

    const { ws } = await openClient();
    const reset = await rpcReq<{ ok: true; key: string }>(ws, "sessions.reset", {
      key: "main",
    });
    expect(reset.ok).toBe(true);
    expect(subagentLifecycleHookMocks.runSubagentEnded).not.toHaveBeenCalled();
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledTimes(1);
    expect(threadBindingMocks.unbindThreadBindingsBySessionKey).toHaveBeenCalledWith({
      targetSessionKey: "agent:main:main",
      targetKind: "acp",
      reason: "session-reset",
      sendFarewell: true,
    });

    ws.close();
  });

  test("sessions.reset emits internal command hook with reason", async () => {
    const { dir } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-main", "hello");

    await writeSessionStore({
      entries: {
        main: { sessionId: "sess-main", updatedAt: Date.now() },
      },
    });

    const { ws } = await openClient();
    const reset = await rpcReq<{ ok: true; key: string }>(ws, "sessions.reset", {
      key: "main",
      reason: "new",
    });
    expect(reset.ok).toBe(true);
    expect(sessionHookMocks.triggerInternalHook).toHaveBeenCalledTimes(1);
    const event = (sessionHookMocks.triggerInternalHook.mock.calls as unknown as Array<[unknown]>)[0]?.[0] as
      | { context?: { previousSessionEntry?: unknown } }
      | undefined;
    if (!event) {
      throw new Error("expected session hook event");
    }
    expect(event).toMatchObject({
      type: "command",
      action: "new",
      sessionKey: "agent:main:main",
      context: {
        commandSource: "gateway:sessions.reset",
      },
    });
    expect(event.context?.previousSessionEntry).toMatchObject({
      sessionId: "sess-main",
    });
    ws.close();
  });

  test("sessions.reset returns unavailable when active run does not stop", async () => {
    const { dir, storePath } = await seedActiveMainSession();
    const waitCallCountAtSnapshotClear: number[] = [];
    bootstrapCacheMocks.clearBootstrapSnapshot.mockImplementation(() => {
      waitCallCountAtSnapshotClear.push(embeddedRunMock.waitCalls.length);
    });

    embeddedRunMock.activeIds.add("sess-main");
    embeddedRunMock.waitResults.set("sess-main", false);

    const { ws } = await openClient();

    const reset = await rpcReq(ws, "sessions.reset", {
      key: "main",
    });
    expect(reset.ok).toBe(false);
    expect(reset.error?.code).toBe("UNAVAILABLE");
    expect(reset.error?.message ?? "").toMatch(/still active/i);
    expectActiveRunCleanup("agent:main:main", ["main", "agent:main:main", "sess-main"], "sess-main");
    expect(waitCallCountAtSnapshotClear).toEqual([1]);
    expect(browserSessionTabMocks.closeTrackedBrowserTabsForSessions).not.toHaveBeenCalled();

    const store = loadSessionStore(storePath, "test") as Record<string, { sessionId?: string }>;
    expect(store["agent:main:main"]?.sessionId).toBe("sess-main");
    const filesAfterResetAttempt = await fs.readdir(dir);
    expect(filesAfterResetAttempt.some((f) => f.startsWith("sess-main.jsonl.reset."))).toBe(false);

    ws.close();
  });

  test("sessions.delete returns unavailable when active run does not stop", async () => {
    const { dir, storePath } = await createSessionStoreDir();
    await writeSingleLineSession(dir, "sess-active", "active");

    await writeSessionStore({
      entries: {
        "discord:group:dev": {
          sessionId: "sess-active",
          updatedAt: Date.now(),
        },
      },
    });

    embeddedRunMock.activeIds.add("sess-active");
    embeddedRunMock.waitResults.set("sess-active", false);

    const { ws } = await openInternalClient();

    const deleted = await rpcReq(ws, "sessions.delete", {
      key: "discord:group:dev",
      internalDeleteKind: "ephemeral",
    });
    expect(deleted.ok).toBe(false);
    expect(deleted.error?.code).toBe("UNAVAILABLE");
    expect(deleted.error?.message ?? "").toMatch(/still active/i);
    expectActiveRunCleanup(
      "agent:main:discord:group:dev",
      ["discord:group:dev", "agent:main:discord:group:dev", "sess-active"],
      "sess-active",
    );
    expect(browserSessionTabMocks.closeTrackedBrowserTabsForSessions).not.toHaveBeenCalled();

    const store = loadSessionStore(storePath, "test") as Record<string, { sessionId?: string }>;
    expect(store["agent:main:discord:group:dev"]?.sessionId).toBe("sess-active");
    const filesAfterDeleteAttempt = await fs.readdir(dir);
    expect(filesAfterDeleteAttempt.some((f) => f.startsWith("sess-active.jsonl.deleted."))).toBe(false);

    ws.close();
  });

  test("webchat clients cannot patch or delete sessions", async () => {
    await createSessionStoreDir();

    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: Date.now(),
        },
        "discord:group:dev": {
          sessionId: "sess-group",
          updatedAt: Date.now(),
        },
      },
    });

    const ws = new WebSocket(`ws://127.0.0.1:${harness.port}`, {
      headers: { origin: `http://127.0.0.1:${harness.port}` },
    });
    trackConnectChallengeNonce(ws);
    await new Promise<void>((resolve) => ws.once("open", resolve));
    await connectOk(ws, {
      client: {
        id: GATEWAY_CLIENT_IDS.WEBCHAT_UI,
        version: "1.0.0",
        platform: "test",
        mode: GATEWAY_CLIENT_MODES.UI,
      },
      scopes: ["operator.admin"],
    });

    const patched = await rpcReq(ws, "sessions.patch", {
      key: "agent:main:discord:group:dev",
      label: "should-fail",
    });
    expect(patched.ok).toBe(false);
    expect(patched.error?.message ?? "").toMatch(/webchat clients cannot patch sessions/i);

    const deleted = await rpcReq(ws, "sessions.delete", {
      key: "agent:main:discord:group:dev",
    });
    expect(deleted.ok).toBe(false);
    expect(deleted.error?.message ?? "").toMatch(/webchat clients cannot delete sessions/i);

    ws.close();
  });

  test("sessions.delete rejects an untyped control-ui admin request", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-sessions-control-ui-delete-"));
    const storePath = path.join(dir, "sessions.json");
    testState.sessionStorePath = storePath;

    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: Date.now(),
        },
        "discord:group:dev": {
          sessionId: "sess-group",
          updatedAt: Date.now(),
        },
      },
    });

    const ws = new WebSocket(`ws://127.0.0.1:${harness.port}`, {
      headers: { origin: `http://127.0.0.1:${harness.port}` },
    });
    trackConnectChallengeNonce(ws);
    await new Promise<void>((resolve) => ws.once("open", resolve));
    await connectOk(ws, {
      client: {
        id: GATEWAY_CLIENT_IDS.CONTROL_UI,
        version: "1.0.0",
        platform: "test",
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
      },
      scopes: ["operator.admin"],
    });

    const deleted = await rpcReq(ws, "sessions.delete", {
      key: "agent:main:discord:group:dev",
    });
    expect(deleted.ok).toBe(false);
    expect(deleted.error?.message ?? "").toMatch(/move the complete chat tree to Trash/i);

    const store = loadSessionStore(storePath, "test") as Record<string, { sessionId?: string }>;
    expect(store["agent:main:discord:group:dev"]).toBeDefined();

    ws.close();
  });
});

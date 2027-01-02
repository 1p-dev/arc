import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * A new chat whose first message goes through the composer queue (a voice note does) starts where the same message
 * sent straight to the `agent` RPC would.
 *
 * End to end in-process: the real `chat.queue.enqueue`, the real queue and its store, the dispatch the gateway wires
 * (`runGatewaySubagentFromSessionInput`), the real `agent` method, routing and session store. Doubled: the harness
 * process (`initializeSession` records its session row as the ACP manager does), the transcription and the run.
 */

const state = vi.hoisted(() => ({
  agentCommand: vi.fn(),
  started: [] as Array<{ sessionKey: string; agent: string }>,
  /** Runs while the harness starts, before its session row is written. */
  whileStarting: undefined as (() => Promise<unknown>) | undefined,
  /** Holds a message sent straight to the `agent` RPC between its start decision and its row. */
  directSend: undefined as Promise<void> | undefined,
  dispatchInbound: vi.fn(),
}));

vi.mock("./agent-audio-transcription.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent-audio-transcription.js")>();
  return {
    ...actual,
    transcribeAudioAttachments: async (params: Parameters<typeof actual.transcribeAudioAttachments>[0]) => {
      if (params.message === DIRECT_TEXT) {
        await state.directSend;
      }
      return await actual.transcribeAudioAttachments(params);
    },
  };
});
vi.mock("../../auto-reply/dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/dispatch.js")>()),
  dispatchInboundMessage: state.dispatchInbound,
}));

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

vi.mock("../../commands/agent.js", () => ({
  agentCommand: state.agentCommand,
  agentCommandFromIngress: state.agentCommand,
}));

vi.mock("../../sessions/chat-attachment-manifest.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/chat-attachment-manifest.js")>()),
  requireChatAttachmentRefsAccess: async () => undefined,
}));

vi.mock("../../acp/control-plane/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/control-plane/manager.js")>()),
  getAcpSessionManager: () => ({
    resolveSession: () => ({ kind: "none" as const, sessionKey: "" }),
    hasRunningTurn: () => false,
    isSettingUpTurn: () => false,
    hasLiveTurn: () => false,
    initializeSession: async (input: {
      cfg: PlayerOneConfig;
      sessionKey: string;
      agent: string;
      expectNoSession?: true;
      pickedPool?: { poolId: string; coversChildren?: boolean };
    }) => {
      state.started.push({ sessionKey: input.sessionKey, agent: input.agent });
      await state.whileStarting?.();
      const target = createSessionTarget({
        sessionKey: input.sessionKey,
        kind: "harness",
        harness: "claude",
        place: { kind: "gateway" },
        recordedAt: 1,
      });
      if (!target.ok) {
        throw new Error(target.error);
      }
      await upsertAcpSessionMeta({
        cfg: input.cfg,
        sessionKey: input.sessionKey,
        sessionTarget: target.target,
        ...(input.expectNoSession ? { expectNoSession: true as const } : {}),
        ...(input.pickedPool ? { pickedPool: input.pickedPool } : {}),
        mutate: () => ({
          backend: "arc-harness",
          agent: input.agent,
          runtimeSessionName: input.sessionKey,
          mode: "persistent",
          state: "idle",
          lastActivityAt: 1,
        }),
      });
    },
  }),
}));

const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { upsertAcpSessionMeta } = await import("../../acp/runtime/session-meta.js");
const { defaultAgentHarnessRow, setAgentHarness } = await import("../../agents/agent-harness/store.js");
const { saveAuthProfileStore } = await import("../../agents/auth-profiles/store.js");
const { invalidateAgentLocalResourcePrincipalCache } = await import("../../agents/policy/local-resource-principal.js");
const { writeAccountPool } = await import("../../agents/routing/pools-store.js");
const { flushRouterCaches } = await import("../../agents/routing/router.js");
const { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } =
  await import("../../agents/routing/store.js");
const { createGatewaySessionInputDeliveryService } = await import("../../agents/session-input/gateway.js");
const { createSessionInputQueueStore } = await import("../../agents/session-input/store.js");
const { __clearAllowlistCache } = await import("../../agents/tools/policy/allowlist.js");
const { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } = await import("../../chat-catalog/store.js");
const { clearConfigCache } = await import("../../config/config.js");
const { resolveSessionFilePath } = await import("../../config/sessions.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { getPlayerOneDb } = await import("../../player-one-db/database.js");
const { closeOrchestrationDb } = await import("../../player-one-db/orchestration-store.js");
const { createSessionTarget } = await import("../../sessions/session-target.js");
const { clearGatewayComposerQueueService, setGatewayComposerQueueService } =
  await import("../composer-queue-runtime.js");
const { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } = await import("../method-scopes.js");
const { runGatewaySubagentFromSessionInput, setFallbackGatewayContext } = await import("../server-plugins.js");
const { loadSessionEntry } = await import("../session-utils.js");
const { ensureAppendableSession } = await import("../../sessions/chat-append-session.js");
const { agentHandlers } = await import("./agent.js");
const { chatQueueHandlers } = await import("./chat-queue.js");
const { createComposerSessionSettingsApplier } = await import("./chat-queue-executors.js");
const { chatHandlers } = await import("./chat.js");
const { sessionsHandlers } = await import("./sessions.js");

/** The text of a message sent straight to a door, not through the queue. */
const DIRECT_TEXT = "sent straight";

/** An ordinary agent's new chat, and a harness agent's. */
const ORDINARY_CHAT = "agent:planner:chat:11111111-1111-4111-8111-111111111111";
const HARNESS_CHAT = "agent:robin:acp:22222222-2222-4222-8222-222222222222";

/** What the microphone recorder sends (`AgentRuntimeProvider`'s voice path). */
const VOICE_NOTE = {
  workspaceId: "ws-1",
  path: "uploads/voice-1.webm",
  fileName: "voice-1.webm",
  mimeType: "audio/webm",
  size: 2048,
  origin: "voice-recorder",
};

let env: ReturnType<typeof createA2aTestEnvironment>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService> | undefined;

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    broadcastToConnIds: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    removeChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function browserClient(scopes = [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE], internal?: Record<string, unknown>) {
  return {
    connId: "conn-browser",
    connect: { role: "operator", scopes, client: { id: "player-one-control-ui", mode: "webchat" } },
    ...(internal ? { internal } : {}),
  };
}

/** A plugin route's client: admin scope, the runtime's backend id, no `internal`. */
function backendClient() {
  return {
    connect: {
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
      client: { id: "gateway-client", mode: "backend", version: "internal", platform: "node" },
    },
  };
}

/** What a test holds, and the requests it started: let go and awaited after it, so a failing one blocks no other. */
const holds: Array<() => void> = [];
const requests: Array<Promise<unknown>> = [];

function hold(): { until: Promise<void>; release: () => void } {
  let release = () => {};
  const until = new Promise<void>((resolve) => {
    release = resolve;
  });
  holds.push(release);
  return { until, release };
}

async function request(call: Promise<void> | void): Promise<void> {
  const sent = Promise.resolve(call);
  requests.push(sent);
  await sent;
}

/** Queues a voice note as `client` and lets the queue run it. */
async function sendVoiceNote(sessionKey: string, client: unknown, extra: Record<string, unknown> = {}) {
  const params = {
    sessionKey,
    idempotencyKey: `note-${state.agentCommand.mock.calls.length}`,
    kind: "message",
    text: "",
    attachments: [VOICE_NOTE],
    ...extra,
  };
  const respond = vi.fn();
  await request(
    chatQueueHandlers["chat.queue.enqueue"]({
      req: { id: "req-1", type: "req", method: "chat.queue.enqueue", params },
      params,
      client: client as never,
      isWebchatConnect: () => true,
      respond,
      context: createContext(),
    }),
  );
  service?.start();
  await service?.drainNow();
  await service?.waitForIdle();
  const [ok, , error] = respond.mock.calls[0] ?? [];
  return { ok: ok as boolean, message: (error as { message?: string } | undefined)?.message };
}

/** One request on the operator's own connection, answered. */
async function ask(
  method: "chat.queue.enqueue" | "chat.queue.remove" | "sessions.patch",
  params: Record<string, unknown>,
): Promise<{ ok: boolean; payload?: Record<string, unknown>; message?: string }> {
  const respond = vi.fn();
  await request(
    { ...chatQueueHandlers, ...sessionsHandlers }[method]({
      req: { id: "req-ask", type: "req", method, params },
      params,
      client: browserClient() as never,
      isWebchatConnect: () => true,
      respond,
      context: createContext(),
    }),
  );
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok, payload, message: (error as { message?: string } | undefined)?.message };
}

/** Queues a voice note with its picks. The queue isn't started, so the note waits. */
const queueNote = (sessionOverrides: Record<string, unknown>) =>
  ask("chat.queue.enqueue", {
    sessionKey: ORDINARY_CHAT,
    idempotencyKey: "waiting-note",
    kind: "message",
    text: "",
    attachments: [VOICE_NOTE],
    sessionOverrides,
  });

/** Sends a message straight to a door with a new chat's picks, as the chat page sends its first one. */
async function sendDirect(door: "agent" | "chat.send", sessionKey: string, picks: Record<string, unknown>) {
  const params = {
    sessionKey,
    message: DIRECT_TEXT,
    idempotencyKey: "direct-1",
    ...(door === "agent" ? { sessionOverrides: picks } : picks),
  };
  const respond = vi.fn();
  await request(
    (door === "agent" ? agentHandlers.agent : chatHandlers["chat.send"])({
      req: { id: "req-direct", type: "req", method: door, params },
      params,
      client: browserClient() as never,
      isWebchatConnect: () => true,
      respond,
      context: createContext(),
    }),
  );
  return respond.mock.calls[0]?.[0] as boolean;
}

const ON_ARC = { runOn: "arc" };

/** Holds a direct send between its start decision and its row's picks; answers the release. */
function holdDirectSend(): () => void {
  const { until, release } = hold();
  state.directSend = until;
  return release;
}

const messagesRun = () => state.agentCommand.mock.calls.map(([run]) => (run as { message: string }).message);

/** The chat's lines about a harness that was passed over, as its transcript holds them. */
function linesAboutHarness(sessionKey: string): string[] {
  const { entry, storePath } = loadSessionEntry(sessionKey);
  if (!entry?.sessionId || !storePath) {
    return [];
  }
  const file = resolveSessionFilePath(entry.sessionId, entry, { sessionsDir: path.dirname(storePath) });
  return (fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "")
    .split("\n")
    .filter((row) => row.includes('"harness-passed-over"'))
    .map((row) => (JSON.parse(row) as { message: { content: string } }).message.content);
}

/** Long enough for a queued message that does not wait to have started the chat. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

function writeConfig(acpEnabled = true): void {
  const config = {
    acp: { enabled: acpEnabled },
    agents: {
      list: [
        { id: "main", default: true },
        { id: "planner", tools: { profile: "coding" } },
      ],
    },
  };
  fs.writeFileSync(path.join(env.directory, "1p.json"), JSON.stringify(config));
  clearConfigCache();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
}

function routePlannerTo(...models: string[]): void {
  routeAgentsTo("planner", models);
}

function routeAgentsTo(agents: string | string[], models: string[]): void {
  const when = [{ provider: "agent", ...(Array.isArray(agents) ? { op: "in" as const } : {}), value: agents }];
  writeRoutingTable({ rules: [{ id: "planner-rule", when, use: { models } }] });
  flushRouterCaches();
}

function writePool(id: string, allowedHarnesses: Array<"arc" | "claude">): void {
  writeAccountPool({
    id,
    name: id,
    isDefault: id === "default",
    strategy: { kind: "inherit" },
    accountOrder: ["anthropic:sub"],
    allowedHarnesses,
  });
}

beforeEach(async () => {
  env = createA2aTestEnvironment("queued-first-message-");
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  setRoutingDbPathForTests(path.join(env.directory, "routing.db"));
  writeConfig();
  saveAuthProfileStore({
    version: 1,
    profiles: {
      "anthropic:sub": { type: "oauth", provider: "anthropic", access: "tok", expires: Date.now() + 3_600_000 },
    },
    usageStats: {},
    accountPlace: { "anthropic:sub": "routable" },
  });
  writePool("default", ["arc", "claude"]);
  routePlannerTo("anthropic/claude-opus-4-6[harness=claude]");
  await setAgentHarness({ ...defaultAgentHarnessRow("robin", "claude"), model: "anthropic/claude-opus-4-6" });
  state.started = [];
  state.whileStarting = undefined;
  state.directSend = undefined;
  state.dispatchInbound.mockReset();
  state.agentCommand.mockReset();
  state.agentCommand.mockResolvedValue({ payloads: [] });
  setFallbackGatewayContext(createContext());
  service = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(getPlayerOneDb()),
    logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: runGatewaySubagentFromSessionInput,
    prepareAttachments: async () => ({ agentId: "planner", message: "what the note says", attachments: [] }),
    completeAttachmentPreparation: async () => undefined,
    applyComposerSessionSettings: createComposerSessionSettingsApplier({
      getGatewayContext: createContext,
      loadGatewayModelCatalog: async () => [],
    }),
  });
  setGatewayComposerQueueService(service);
});

afterEach(async () => {
  for (const release of holds.splice(0)) {
    release();
  }
  await Promise.allSettled(requests.splice(0));
  clearGatewayComposerQueueService();
  service?.stop();
  service = undefined;
  closeOrchestrationDb();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  flushRouterCaches();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
});

describe("a new chat whose first message is queued", () => {
  it.each([
    ["a harness agent's", HARNESS_CHAT],
    ["an ordinary agent's, routed to a harness,", ORDINARY_CHAT],
  ])("%s starts on the harness and runs the operator's voice note there", async (_name, sessionKey) => {
    expect(await sendVoiceNote(sessionKey, browserClient())).toEqual({ ok: true, message: undefined });
    expect(state.started).toEqual([{ sessionKey, agent: "claude" }]);
    expect(loadSessionEntry(sessionKey).entry).toMatchObject({ messageOrigin: "operator", acp: { agent: "claude" } });
    expect(state.agentCommand).toHaveBeenCalledTimes(1);
    expect(state.agentCommand.mock.calls[0]?.[0]).toMatchObject({ sessionKey, message: "what the note says" });
  });

  it("picks its harness by what the picked pool allows, and its turn is judged by that pool too", async () => {
    writePool("default", ["arc"]);
    writePool("picked", ["claude"]);
    const sent = await sendVoiceNote(ORDINARY_CHAT, browserClient(), { sessionOverrides: { poolId: "picked" } });
    expect(sent).toEqual({ ok: true, message: undefined });
    expect(state.started).toEqual([{ sessionKey: ORDINARY_CHAT, agent: "claude" }]);
    expect(state.agentCommand).toHaveBeenCalledTimes(1);
    expect(loadSessionEntry(ORDINARY_CHAT).entry).toMatchObject({ poolId: "picked", poolAssignedBy: "operator" });
  });

  it("starts where the first model runs on Auto pick, and leaves Auto unasked while a model names a harness", async () => {
    const use = (...models: string[]) => {
      writeRoutingTable({
        rules: [{ id: "agent-planner", when: [{ provider: "agent", value: "planner" }], use: { auto: true, models } }],
      });
      flushRouterCaches();
    };
    use("anthropic/claude-opus-4-6", "anthropic/claude-sonnet-4-6[harness=claude]");
    expect((await sendVoiceNote(ORDINARY_CHAT, browserClient())).ok).toBe(true);
    expect(state.started).toEqual([]);
    expect(loadSessionEntry(ORDINARY_CHAT).entry?.autoModelAsked).toBe(true);
    // No model names a harness: Auto is asked once the recording is text, as before.
    use("anthropic/claude-opus-4-6", "anthropic/claude-sonnet-4-6");
    const second = "agent:planner:chat:33333333-3333-4333-8333-333333333333";
    expect((await sendVoiceNote(second, browserClient())).ok).toBe(true);
    expect(loadSessionEntry(second).entry?.autoModelAsked).toBeUndefined();
  });

  it("stays on Arc when nothing routes it to a harness", async () => {
    routePlannerTo("anthropic/claude-opus-4-6");
    expect((await sendVoiceNote(ORDINARY_CHAT, browserClient())).ok).toBe(true);
    expect(state.started).toEqual([]);
    expect(state.agentCommand).toHaveBeenCalledTimes(1);
    expect(loadSessionEntry(ORDINARY_CHAT).entry?.acp).toBeUndefined();
  });

  it("says once, before its first turn, that it runs on Arc because the pool does not allow the rule's harness", async () => {
    writePool("default", ["arc"]);
    routeAgentsTo(
      ["planner", "main"],
      ["anthropic/claude-opus-4-6[harness=claude]", "anthropic/claude-opus-4-6[harness=arc]"],
    );
    let atRun: string[] = [];
    state.agentCommand.mockImplementationOnce(async () => {
      atRun = linesAboutHarness(ORDINARY_CHAT);
      return { payloads: [] };
    });
    expect((await sendVoiceNote(ORDINARY_CHAT, browserClient())).ok).toBe(true);
    expect(state.started).toEqual([]);
    expect(atRun).toEqual([expect.stringContaining("This chat runs on Arc: ")]);
    expect(atRun[0]).toContain("does not allow Claude Code");
    expect((await sendVoiceNote(ORDINARY_CHAT, browserClient())).ok).toBe(true);
    expect(linesAboutHarness(ORDINARY_CHAT)).toHaveLength(1);
  });

  it("is refused with the reason, and queues nothing, when the app of the agent's own first model can't start", async () => {
    writePool("default", ["arc"]);
    routePlannerTo("anthropic/claude-opus-4-6[harness=claude]", "anthropic/claude-opus-4-6[harness=arc]");
    const sent = await sendVoiceNote(ORDINARY_CHAT, browserClient());
    expect(sent.ok).toBe(false);
    expect(sent.message).toContain("does not allow Claude Code");
    expect(state.started).toEqual([]);
    expect(service?.getComposerQueueSnapshot(ORDINARY_CHAT).items).toEqual([]);
    expect(loadSessionEntry(ORDINARY_CHAT).entry).toBeUndefined();
  });

  it("keeps a chat that started on Arc there when a rule changes later", async () => {
    routePlannerTo("anthropic/claude-opus-4-6");
    await sendVoiceNote(ORDINARY_CHAT, browserClient());
    routePlannerTo("anthropic/claude-opus-4-6[harness=claude]");
    expect((await sendVoiceNote(ORDINARY_CHAT, browserClient())).ok).toBe(true);
    expect(state.started).toEqual([]);
    expect(state.agentCommand).toHaveBeenCalledTimes(2);
  });

  it("answers the operator with the reason, and queues nothing, when the chat may not start", async () => {
    writeConfig(false);
    const sent = await sendVoiceNote(HARNESS_CHAT, browserClient());
    expect(sent.ok).toBe(false);
    expect(sent.message).toContain("Harness chats are turned off");
    expect(service?.getComposerQueueSnapshot(HARNESS_CHAT).items).toEqual([]);
    expect(loadSessionEntry(HARNESS_CHAT).entry).toBeUndefined();
  });

  it("waits for a message sent straight to the agent RPC, and joins the chat where that one started it", async () => {
    const release = holdDirectSend();
    const direct = sendDirect("agent", ORDINARY_CHAT, ON_ARC);
    const queued = sendVoiceNote(ORDINARY_CHAT, browserClient());
    await settle();
    expect(state.started).toEqual([]);
    expect(loadSessionEntry(ORDINARY_CHAT).entry).toBeUndefined();
    release();
    expect(await direct).toBe(true);
    expect(await queued).toEqual({ ok: true, message: undefined });
    expect(state.started).toEqual([]);
    expect(loadSessionEntry(ORDINARY_CHAT).entry?.acp).toBeUndefined();
    expect(messagesRun()).toEqual([DIRECT_TEXT, "what the note says"]);
  });

  it("waits for a direct message whose harness has started, whose pool is on the row with its session", async () => {
    writePool("default", ["arc"]);
    writePool("picked", ["claude"]);
    const release = holdDirectSend();
    const direct = sendDirect("agent", ORDINARY_CHAT, { poolId: "picked", poolCoversChildren: false });
    await vi.waitFor(() => expect(loadSessionEntry(ORDINARY_CHAT).entry?.acp).toBeDefined());
    expect(loadSessionEntry(ORDINARY_CHAT).entry).toMatchObject({
      poolId: "picked",
      poolAssignedBy: "operator",
      poolCoversChildren: false,
    });
    const queued = sendVoiceNote(ORDINARY_CHAT, browserClient());
    await settle();
    expect(service?.getComposerQueueSnapshot(ORDINARY_CHAT).items).toEqual([]);
    expect(messagesRun()).toEqual([]);
    release();
    expect(await direct).toBe(true);
    expect(await queued).toEqual({ ok: true, message: undefined });
    expect(messagesRun()).toEqual([DIRECT_TEXT, "what the note says"]);
    expect(state.started).toEqual([{ sessionKey: ORDINARY_CHAT, agent: "claude" }]);
    expect(loadSessionEntry(ORDINARY_CHAT).entry).toMatchObject({ poolId: "picked", poolAssignedBy: "operator" });
  });

  it("does not wait for a message sent straight into a chat that had started", async () => {
    routePlannerTo("anthropic/claude-opus-4-6");
    await sendVoiceNote(ORDINARY_CHAT, browserClient());
    const release = holdDirectSend();
    const direct = sendDirect("agent", ORDINARY_CHAT, {});
    expect((await sendVoiceNote(ORDINARY_CHAT, browserClient())).ok).toBe(true);
    expect(messagesRun()).toEqual(["what the note says", "what the note says"]);
    release();
    await direct;
  });

  it("waits for a message sent with chat.send until the chat's row is saved, not for its run", async () => {
    const { until: rowSaved, release: saveRow } = hold();
    const { until: runEnded, release: endRun } = hold();
    state.dispatchInbound.mockImplementation(
      async ({ replyOptions }: { replyOptions: { onSessionRowSaved: () => void } }) => {
        await rowSaved;
        await ensureAppendableSession(ORDINARY_CHAT);
        replyOptions.onSessionRowSaved();
        await runEnded;
      },
    );
    expect(await sendDirect("chat.send", ORDINARY_CHAT, ON_ARC)).toBe(true);
    const queued = sendVoiceNote(ORDINARY_CHAT, browserClient());
    await settle();
    expect(state.started).toEqual([]);
    // The row says whose chat it is, not that it has started: the note is neither queued nor run yet.
    expect(loadSessionEntry(ORDINARY_CHAT).entry).toMatchObject({ messageOrigin: "operator", startRefused: true });
    expect(service?.getComposerQueueSnapshot(ORDINARY_CHAT).items).toEqual([]);
    expect(messagesRun()).toEqual([]);
    saveRow();
    expect(await queued).toEqual({ ok: true, message: undefined });
    expect(messagesRun()).toEqual(["what the note says"]);
    expect(loadSessionEntry(ORDINARY_CHAT).entry?.startRefused).toBeUndefined();
    expect(state.started).toEqual([]);
    expect(loadSessionEntry(ORDINARY_CHAT).entry?.acp).toBeUndefined();
    endRun();
  });

  it("starts the chat itself when a chat.send ahead of it ended without a row", async () => {
    state.dispatchInbound.mockRejectedValue(new Error("dispatch failed"));
    await sendDirect("chat.send", ORDINARY_CHAT, ON_ARC);
    expect((await sendVoiceNote(ORDINARY_CHAT, browserClient())).ok).toBe(true);
    expect(loadSessionEntry(ORDINARY_CHAT).entry?.sessionId).toBeTruthy();
    expect(state.started).toEqual([{ sessionKey: ORDINARY_CHAT, agent: "claude" }]);
  });

  it("is refused when the message ahead of it was refused with its picks, and starts the chat when sent again", async () => {
    writePool("default", ["claude"]);
    const release = holdDirectSend();
    const direct = sendDirect("agent", ORDINARY_CHAT, { thinkingLevel: "no-such-level" });
    const queued = sendVoiceNote(ORDINARY_CHAT, browserClient());
    release();
    expect(await direct).toBe(false);
    expect((await queued).message).toContain("Pick it again");
    expect(service?.getComposerQueueSnapshot(ORDINARY_CHAT).items).toEqual([]);
    expect((await sendVoiceNote(ORDINARY_CHAT, browserClient())).ok).toBe(true);
    expect(state.started).toEqual([{ sessionKey: ORDINARY_CHAT, agent: "claude" }]);
  });

  it("is refused, with nothing queued, when the chat got a session while its harness started", async () => {
    state.whileStarting = () => ensureAppendableSession(ORDINARY_CHAT);
    const sent = await sendVoiceNote(ORDINARY_CHAT, browserClient());
    expect(sent.ok).toBe(false);
    expect(sent.message).toContain("another message started this chat first");
    expect(loadSessionEntry(ORDINARY_CHAT).entry?.acp).toBeUndefined();
    expect(service?.getComposerQueueSnapshot(ORDINARY_CHAT).items).toEqual([]);
  });

  const outsideApp = { source: "workspace", name: "org-map", scopeProjectId: "p-1", credential: "cred-1" };
  const others: Array<[string, () => unknown]> = [
    ["a write-only connection", () => browserClient([READ_SCOPE, WRITE_SCOPE])],
    ["an app that does not act as the owner", () => browserClient(undefined, { app: outsideApp })],
    ["a connection the runtime marked", () => browserClient(undefined, { operatorQueuedMessage: true })],
    ["a runtime backend client with admin scope", () => backendClient()],
  ];
  it.each(others)("starts no harness for %s", async (_name, client) => {
    await sendVoiceNote(ORDINARY_CHAT, client());
    await sendVoiceNote(HARNESS_CHAT, client());
    expect(state.started).toEqual([]);
    expect(loadSessionEntry(HARNESS_CHAT).entry?.acp).toBeUndefined();
    expect(loadSessionEntry(HARNESS_CHAT).entry?.messageOrigin).not.toBe("operator");
  });
});

describe("the picks of a new chat's queued first message", () => {
  beforeEach(() => {
    routePlannerTo("anthropic/claude-opus-4-6");
    writePool("picked", ["arc", "claude"]);
    writePool("newer", ["arc", "claude"]);
  });

  const rowOf = () => loadSessionEntry(ORDINARY_CHAT).entry;

  it("are the chat's as soon as it is queued, and no longer the queued row's", async () => {
    expect((await queueNote({ poolId: "picked", poolCoversChildren: false, thinkingLevel: "high" })).ok).toBe(true);
    expect(rowOf()).toMatchObject({
      poolId: "picked",
      poolAssignedBy: "operator",
      poolCoversChildren: false,
      thinkingLevel: "high",
    });
    const { payload_json } = getPlayerOneDb().prepare("SELECT payload_json FROM session_input_queue").get() as {
      payload_json: string;
    };
    const payload = JSON.parse(payload_json) as { input: Record<string, unknown> };
    expect(payload.input).not.toHaveProperty("sessionOverrides");
    expect(payload).not.toHaveProperty("poolOverrideAuthorized");
  });

  it("don't replace a pool written to the chat while it waits", async () => {
    expect((await queueNote({ poolId: "picked" })).ok).toBe(true);
    expect((await ask("sessions.patch", { key: ORDINARY_CHAT, poolId: "newer" })).ok).toBe(true);
    service?.start();
    await service?.drainNow();
    await service?.waitForIdle();
    expect(messagesRun()).toEqual(["what the note says"]);
    expect(rowOf()).toMatchObject({ poolId: "newer" });
  });

  it("wait with a second message while the first one does, since that one runs on its own", async () => {
    expect((await queueNote({ poolId: "picked" })).ok).toBe(true);
    const second = {
      sessionKey: ORDINARY_CHAT,
      idempotencyKey: "second-note",
      kind: "message",
      text: "",
      attachments: [VOICE_NOTE],
    };
    expect((await ask("chat.queue.enqueue", { ...second, sessionOverrides: { poolId: "newer" } })).ok).toBe(true);
    expect(rowOf()).toMatchObject({ poolId: "picked" });
    const pools: unknown[] = [];
    state.agentCommand.mockImplementation(async () => {
      pools.push(rowOf()?.poolId);
      return { payloads: [] };
    });
    service?.start();
    await vi.waitFor(async () => {
      await service?.drainNow();
      expect(pools).toEqual(["picked", "newer"]);
    });
  });

  it("no longer ask Auto once it was taken off, when the message is removed and another one runs", async () => {
    expect((await queueNote({ autoModel: true })).ok).toBe(true);
    expect(rowOf()).toMatchObject({ autoModelPending: true });
    // What the page queues behind the note when Auto is taken off after it was sent. It is applied before the next message.
    const backToRouting = { kind: "session-settings", patch: { model: null, thinkingLevel: null } };
    const queued = { sessionKey: ORDINARY_CHAT, idempotencyKey: "back-to-routing", ...backToRouting };
    expect((await ask("chat.queue.enqueue", queued)).ok).toBe(true);
    const removed = await ask("chat.queue.remove", { sessionKey: ORDINARY_CHAT, idempotencyKey: "waiting-note" });
    expect(removed.payload).toMatchObject({ cancelled: true });
    const next = { sessionKey: ORDINARY_CHAT, idempotencyKey: "next-note", kind: "message", text: "" };
    expect((await ask("chat.queue.enqueue", { ...next, attachments: [VOICE_NOTE] })).ok).toBe(true);
    const asksAuto: unknown[] = [];
    state.agentCommand.mockImplementation(async () => {
      asksAuto.push(rowOf()?.autoModelPending);
      return { payloads: [] };
    });
    service?.start();
    await vi.waitFor(async () => {
      await service?.drainNow();
      expect(asksAuto).toEqual([undefined]);
    });
    await service?.waitForIdle();
    expect(service?.getComposerQueueSnapshot(ORDINARY_CHAT).items).toEqual([]);
  });

  it("refuse it, with no chat and nothing queued, when one can't be stored", async () => {
    expect((await queueNote({ poolId: "picked", thinkingLevel: "no-such-level" })).ok).toBe(false);
    expect(rowOf()).toBeUndefined();
    expect(service?.getComposerQueueSnapshot(ORDINARY_CHAT).items).toEqual([]);
  });

  it("stamps messageOrigin=api on a brand-new dashboard chat queued by a write-only device, with or without picks", async () => {
    const writer = browserClient([READ_SCOPE, WRITE_SCOPE]);
    const plainKey = "agent:planner:dashboard:write-only-queued-plain";
    const picksKey = "agent:planner:dashboard:write-only-queued-picks";
    const ownerKey = "agent:planner:dashboard:owner-queued-plain";
    const appendKey = "agent:planner:dashboard:write-only-append";

    const plainRes = await sendVoiceNote(plainKey, writer, { idempotencyKey: "wo-plain" });
    expect(plainRes.ok).toBe(true);
    expect(loadSessionEntry(plainKey).entry?.messageOrigin).toBe("api");

    const picksRes = await sendVoiceNote(picksKey, writer, {
      idempotencyKey: "wo-picks",
      sessionOverrides: { thinkingLevel: "low" },
    });
    expect(picksRes.ok).toBe(true);
    expect(loadSessionEntry(picksKey).entry).toMatchObject({
      thinkingLevel: "low",
      messageOrigin: "api",
    });

    const ownerRes = await sendVoiceNote(ownerKey, browserClient(), { idempotencyKey: "owner-plain" });
    expect(ownerRes.ok).toBe(true);
    expect(loadSessionEntry(ownerKey).entry?.messageOrigin).toBeUndefined();

    await ensureAppendableSession(appendKey, { newSessionMessageOrigin: "api" });
    expect(loadSessionEntry(appendKey).entry?.messageOrigin).toBe("api");
    // Calling ensureAppendableSession with an origin on an already-created owner row does not overwrite it.
    await ensureAppendableSession(ownerKey, { newSessionMessageOrigin: "api" });
    expect(loadSessionEntry(ownerKey).entry?.messageOrigin).toBeUndefined();
  });
});

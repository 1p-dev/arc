/**
 * Tests for late-failing Inbox replies whose entry will no longer ask the
 * operator about them (answered, dismissed, closed, or an already-read one-way
 * notice):
 *
 * 1. Instead of staying silently held in `session_input_queue` on a History
 *    entry with no chat notice, `noteOperatorInboxRowHeld` settles the reply
 *    through `settleHeldInboxRepliesForEntry`, preserving its words in the
 *    chat's `session-input-failed` notice and dropping its queue row.
 *    (Fails on pre-fix code where all four rows remain held with 0 chat notices.)
 * 2. Entries in their dismiss Undo window (`pendingDismissAt`), deferred live
 *    entries (`heldUntil`), still-unread one-way notices (`noticeUnread = 1`),
 *    and held answers (`kind: "answer"`) stay held unchanged.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { createGatewaySessionInputDeliveryService } from "../agents/session-input/gateway.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import { __clearAllowlistCache } from "../agents/tools/policy/allowlist.js";
import {
  noteOperatorInboxRowHeld,
  noteOperatorInboxRowSettled,
  noteOperatorInboxRowWaiting,
  resetOperatorConversationStateForTests,
  syncOperatorReplyTurnDispatch,
} from "../channels/operator/conversation-state.js";
import { answerOwnQuestionHere } from "../channels/operator/own-questions.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  closeOperatorRequest,
  finalizeDuePendingDismissals,
  getOperatorRequest,
  notifyOperator,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import { installOperatorChatBridge, operatorRequestTurnInput } from "../channels/operator/request-entries.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../plugins/runtime/index.js";
import { clearCommandLane, resetAllLanes } from "../process/command-queue.js";
import { createInboxReplyBridge } from "./inbox-reply-bridge.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { createChatRunState } from "./server-chat.js";
import { agentHandlers } from "./server-methods/agent.js";
import { operatorHandlers } from "./server-methods/operator.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import { runGatewaySubagentFromSessionInput, setFallbackGatewayContextResolver } from "./server-plugins.js";
import { ensureAndBindSessionGeneration, resolveSessionGenerationIdentity } from "./session-generation-identity.js";
import { createGatewayBoundSessionInputRuntime } from "./session-input-runtime.js";
import { loadSessionEntry } from "./session-utils.js";

const state = vi.hoisted(() => ({
  agentCommand: vi.fn(),
}));

vi.mock("../commands/agent.js", () => ({
  agentCommand: state.agentCommand,
  agentCommandFromIngress: state.agentCommand,
}));

const WORKER_CHAT_KEY = "agent:worker:chat:74444444-4444-4444-8444-444444444444";
const WORKER_SESSION_ID = "sid-worker-inbox-late-failed-reply";
const CATALOG = [{ id: "gpt-5.4", name: "GPT-5.4", provider: "openai", contextWindow: 128_000 }];

type MockAgentCommandOpts = {
  runId?: string;
  sessionKey?: string;
  message?: string;
  inputSystemEntry?: { type?: string; text?: string; data?: Record<string, unknown> };
};

let env: ReturnType<typeof createA2aTestEnvironment>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService> | undefined;
let store: ReturnType<typeof createSessionInputQueueStore> | undefined;
let uninstallBridge: (() => void) | undefined;
let gatewayContext: GatewayRequestContext;
let fakeNow = Date.now();

function makeGatewayContext(): GatewayRequestContext {
  const chatRunState = createChatRunState();
  return {
    broadcast: vi.fn(),
    broadcastToConnIds: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: chatRunState.buffers,
    chatDeltaSentAt: chatRunState.deltaSentAt,
    chatAbortedRuns: chatRunState.abortedRuns,
    addChatRun: (runId: string, entry: { sessionKey: string; clientRunId: string }) => {
      chatRunState.registry.add(runId, entry);
    },
    removeChatRun: (runId: string, clientRunId: string, sessionKey?: string) =>
      chatRunState.registry.remove(runId, clientRunId, sessionKey),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    loadGatewayModelCatalog: async () => CATALOG,
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function backendClient(): GatewayClient {
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: ["operator.read", "operator.write", "operator.admin"],
      client: {
        id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
        mode: GATEWAY_CLIENT_MODES.BACKEND,
        version: "internal",
        platform: "node",
      },
    },
  };
}

function operatorUiClient(): GatewayClient {
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: ["operator.read", "operator.write", "operator.admin"],
      client: {
        id: GATEWAY_CLIENT_IDS.WEBCHAT_UI,
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
        version: "1.0.0",
        platform: "web",
      },
    },
  };
}

async function callOperatorRpc(
  method: string,
  params: Record<string, unknown>,
  client: GatewayClient = operatorUiClient(),
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let ok = false;
  let payload: Record<string, unknown> = {};
  const handler = operatorHandlers[method];
  if (!handler) {
    throw new Error(`missing operator handler ${method}`);
  }
  await handler({
    req: { id: `req-${method}`, type: "req", method, params },
    params,
    client,
    isWebchatConnect: () => client.connect.client.mode === GATEWAY_CLIENT_MODES.WEBCHAT,
    respond: (resOk, resPayload) => {
      ok = resOk;
      payload = (resPayload ?? {}) as Record<string, unknown>;
    },
    context: gatewayContext,
  });
  return { ok, payload };
}

async function waitForAgentRun(runId: string, timeoutMs: number) {
  let result: Record<string, unknown> = { status: "timeout", waitExpired: true };
  await agentHandlers["agent.wait"]({
    req: { id: `wait-${runId}`, type: "req", method: "agent.wait", params: { runId, timeoutMs } },
    params: { runId, timeoutMs },
    client: backendClient(),
    isWebchatConnect: () => false,
    respond: (_ok, payload) => {
      if (payload && typeof payload === "object") {
        result = payload as Record<string, unknown>;
      }
    },
    context: gatewayContext,
  });
  return result as {
    status: "ok" | "error" | "timeout";
    error?: string;
    failoverReason?: string;
    cooldownResetAt?: number;
    errorCode?: string;
    waitExpired?: boolean;
  };
}

async function seedChat(sessionKey: string, sessionId: string, agentId = "worker"): Promise<string> {
  const loaded = loadSessionEntry(sessionKey);
  await SessionStore.upsert(loaded.storePath, loaded.canonicalKey, {
    sessionId,
    updatedAt: fakeNow,
    playerOneSessionVersion: 1,
  });
  const after = loadSessionEntry(sessionKey);
  const identity = resolveSessionGenerationIdentity({
    sessionKey: after.canonicalKey,
    sessionId,
    agentId,
    storePath: after.storePath,
    sessionFile: after.entry?.sessionFile,
    playerOneSessionVersion: 1,
  });
  const bound = ensureAndBindSessionGeneration(identity, { requireCatalogueRow: false });
  expect(bound.ok).toBe(true);
  return identity.transcriptPath;
}

function readQueueRows(sessionKey: string) {
  return getPlayerOneDb()
    .prepare(
      "SELECT delivery_id, session_key, idempotency_key, attempts, available_at, cooldown_until, delivery_issue FROM session_input_queue WHERE session_key = ? ORDER BY created_at ASC, rowid ASC",
    )
    .all(sessionKey) as Array<Record<string, unknown>>;
}

function readReceipt(sessionKey: string, idempotencyKey: string) {
  return getPlayerOneDb()
    .prepare("SELECT outcome FROM session_input_receipts WHERE session_key = ? AND idempotency_key = ?")
    .get(sessionKey, idempotencyKey) as { outcome?: string } | undefined;
}

function failureNoticeEntries(filePath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => {
      const msg = entry.message as { playerOneSystem?: { type?: string } } | undefined;
      return entry.type === "message" && msg?.playerOneSystem?.type === "session-input-failed";
    });
}

function buildServiceAndBridge(): ReturnType<typeof createGatewaySessionInputDeliveryService> {
  store = createSessionInputQueueStore(getPlayerOneDb());
  const svc = createGatewaySessionInputDeliveryService({
    store,
    subagent: {
      waitForRun: async ({ runId, timeoutMs }) => await waitForAgentRun(runId, Math.min(timeoutMs ?? 5_000, 5_000)),
    },
    runFromStoredAuthority: runGatewaySubagentFromSessionInput,
    onInboxRowHeld: (_item, info) => noteOperatorInboxRowHeld(info),
    onInboxRowWaiting: (_item, info) => {
      noteOperatorInboxRowWaiting(info);
    },
    onInboxRowSettled: (_item, info) => {
      noteOperatorInboxRowSettled(info);
    },
    onInboxReplyDispatching: (_item, info) => {
      syncOperatorReplyTurnDispatch(info);
    },
    logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    now: () => fakeNow,
    processStartedAt: fakeNow - 60_000,
    maxAttempts: 3,
    pollIntervalMs: 60_000,
    retryDelayMs: () => 50,
  });
  setGatewaySessionInputRuntime(createGatewayBoundSessionInputRuntime(svc));

  const inboxBridge = createInboxReplyBridge({
    deliverSessionInput: (params) => svc.deliver(params),
    readRunDispatchId: (deliveryId) => svc.readRunDispatchIdForGateway(deliveryId),
    listHeldReplies: (options) => svc.listHeldInboxItems(options),
    retryHeldReply: (params) => svc.retryHeldInboxItem(params),
    discardHeldReply: (params) => svc.discardHeldInboxItem(params),
    settleHeldRepliesForEntry: (params) => svc.settleHeldInboxItemsForEntry(params),
    now: () => fakeNow,
    warn: vi.fn(),
  });

  uninstallBridge?.();
  uninstallBridge = installOperatorChatBridge({
    appendPassive: async () => ({ ok: true }),
    deliverTurn: async (params) =>
      svc.deliver({
        sessionKey: params.sessionKey,
        idempotencyKey: params.idempotencyKey,
        steerMode: params.steerMode,
        input: operatorRequestTurnInput(params.input),
      }),
    deliverReplyTurn: inboxBridge.deliverReplyTurn,
    resolveReplySession: inboxBridge.resolveReplySession,
    inspectReplyTarget: inboxBridge.inspectReplyTarget,
    readThreadTurn: inboxBridge.readThreadTurn,
    listHeldReplies: inboxBridge.listHeldReplies,
    retryHeldReply: inboxBridge.retryHeldReply,
    discardHeldReply: inboxBridge.discardHeldReply,
    settleHeldRepliesForEntry: inboxBridge.settleHeldRepliesForEntry,
    chatTitle: () => "Worker chat",
    warn: vi.fn(),
  });
  return svc;
}

async function stepDrainUntilSettledOrHeld(maxRounds = 30) {
  service?.start();
  for (let round = 0; round < maxRounds; round += 1) {
    await service?.drainNow();
    await service?.waitForIdle();
    const active = readQueueRows(WORKER_CHAT_KEY).filter((row) => !row.delivery_issue);
    if (active.length === 0) {
      return;
    }
    const earliest = Math.min(...active.map((row) => Number(row.available_at ?? fakeNow)));
    fakeNow = earliest > fakeNow ? earliest + 10 : fakeNow + 6_000;
  }
}

beforeEach(() => {
  fakeNow = Date.now();
  state.agentCommand.mockReset();
  env = createA2aTestEnvironment("inbox-late-failed-reply-");
  setOrchestrationDbPathForTests(path.join(env.directory, "orchestration.db"));
  setPlayerOneDbPathForTests(env.dbPath);
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  env.writeAgentsConfig([
    { id: "main", default: true },
    { id: "worker", name: "Worker", workspace: path.join(env.directory, "workspaces", "worker") },
  ]);
  clearConfigCache();
  __clearAllowlistCache();
  invalidateAgentLocalResourcePrincipalCache();
  clearOperatorChannelAdapters();
  resetOperatorConversationStateForTests();
  getOrchestrationDb();
  gatewayContext = makeGatewayContext();
  setFallbackGatewayContextResolver(() => gatewayContext);
  service = buildServiceAndBridge();
});

afterEach(() => {
  clearCommandLane(resolveSessionLane(WORKER_CHAT_KEY));
  resetAllLanes();
  uninstallBridge?.();
  uninstallBridge = undefined;
  stopOperatorDeadlineTimer();
  service?.stop();
  service = undefined;
  store = undefined;
  clearGatewaySessionInputRuntime();
  setFallbackGatewayContextResolver(() => undefined);
  clearOperatorChannelAdapters();
  resetOperatorConversationStateForTests();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  __clearAllowlistCache();
  invalidateAgentLocalResourcePrincipalCache();
  env.dispose();
});

describe("late-failed Inbox replies on entries that no longer ask the operator", () => {
  it("writes the chat failure notice and drops the row when a reply fails terminally on an answered, dismissed, closed, or already-read notice entry", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);

    const askAnswered = await askOperator({
      question: "Answered entry?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      options: ["Yes", "No"],
    });
    const askDismissed = await askOperator({
      question: "Dismissed entry?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    const askClosed = await askOperator({
      question: "Closed entry?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    const readNotice = await notifyOperator({
      message: "Nightly backup finished.",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      showInBell: true,
    });

    // Queue fresh replies (attempts = 0) while the service is stopped.
    service!.stop();
    const cases = [
      { id: askAnswered.requestId, key: "late-fail-answered-1", words: "Words for the answered entry." },
      { id: askDismissed.requestId, key: "late-fail-dismissed-2", words: "Words for the dismissed entry." },
      { id: askClosed.requestId, key: "late-fail-closed-3", words: "Words for the closed entry." },
      { id: readNotice.requestId, key: "late-fail-read-notice-4", words: "Words for the already-read notice." },
    ];
    for (const item of cases) {
      const replied = await callOperatorRpc("operator.replyToRequest", {
        requestId: item.id,
        message: item.words,
        idempotencyKey: item.key,
      });
      expect(replied.ok).toBe(true);
    }

    // Settle or mark read all four entries while their fresh replies stay queued.
    expect(
      (await answerOwnQuestionHere({ requestId: askAnswered.requestId, sessionKey: WORKER_CHAT_KEY, answer: "Yes" }))
        .ok,
    ).toBe(true);
    expect(
      (await callOperatorRpc("operator.dismissRequest", { requestId: askDismissed.requestId, undoWindowMs: 0 })).ok,
    ).toBe(true);
    await finalizeDuePendingDismissals();
    expect(
      (
        await closeOperatorRequest({
          requestId: askClosed.requestId,
          outcome: "Done elsewhere",
          closedBySessionKey: WORKER_CHAT_KEY,
        })
      ).ok,
    ).toBe(true);
    expect((await callOperatorRpc("operator.markNoticesRead", { requestIds: [readNotice.requestId] })).ok).toBe(true);
    expect(getOperatorRequest(readNotice.requestId)?.unread).toBeUndefined();

    // Let all four fresh replies fail terminally before work starts.
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      if (opts.inputSystemEntry?.data?.event === "reply") {
        throw new Error("provider rejected context before start");
      }
    });
    await stepDrainUntilSettledOrHeld();

    // Every failed reply's words are written in a chat failure notice and its queue row is dropped.
    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);
    const notices = failureNoticeEntries(transcriptPath);
    expect(notices).toHaveLength(cases.length);
    for (const item of cases) {
      expect(readReceipt(WORKER_CHAT_KEY, item.key)?.outcome).toBe("dropped");
      const matched = notices.find((entry) => JSON.stringify(entry.message).includes(item.words));
      expect(matched).toBeDefined();
      const msg = matched?.message as { playerOneSystem?: { data?: Record<string, unknown> } } | undefined;
      expect(msg?.playerOneSystem?.data).toMatchObject({ inboxKind: "reply", cardOnly: true });

      const thread = await callOperatorRpc("operator.inboxThreadAll", { id: item.id });
      expect(thread.payload.heldReplies).toBeUndefined();
      expect(thread.payload.conversationState).not.toBe("not_delivered");
    }
  });

  it("keeps replies held during a dismiss Undo window, on heldUntil entries, on unread one-way notices, and leaves held answers unchanged", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);

    const askUndo = await askOperator({
      question: "Undo-window entry?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    const askDeferred = await askOperator({
      question: "Deferred heldUntil entry?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    const unreadNotice = await notifyOperator({
      message: "Still-unread notice.",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      showInBell: true,
    });
    const askAnswer = await askOperator({
      question: "Approve invoice?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      options: ["Approve", "Reject"],
    });

    service!.stop();
    await callOperatorRpc("operator.replyToRequest", {
      requestId: askUndo.requestId,
      message: "Keep held during dismiss undo.",
      idempotencyKey: "keep-held-undo-1",
    });
    await callOperatorRpc("operator.replyToRequest", {
      requestId: askDeferred.requestId,
      message: "Keep held on heldUntil entry.",
      idempotencyKey: "keep-held-deferred-2",
    });
    await callOperatorRpc("operator.replyToRequest", {
      requestId: unreadNotice.requestId,
      message: "Keep held on unread notice.",
      idempotencyKey: "keep-held-unread-notice-3",
    });

    // Put askUndo into its Undo window, askDeferred under heldUntil, and answer askAnswer.
    expect(
      (await callOperatorRpc("operator.dismissRequest", { requestId: askUndo.requestId, undoWindowMs: 30_000 })).ok,
    ).toBe(true);
    getOrchestrationDb()
      .prepare("UPDATE operator_requests SET heldUntil = ? WHERE id = ?")
      .run(new Date(Date.now() + 3_600_000).toISOString(), askDeferred.requestId);
    expect(
      (await callOperatorRpc("operator.respondToRequest", { requestId: askAnswer.requestId, answer: "Approve" })).ok,
    ).toBe(true);

    // Fail both replies and the settling answer terminally.
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      const event = opts.inputSystemEntry?.data?.event;
      if (event === "reply" || event === "answered") {
        throw new Error("provider rejected context before start");
      }
    });
    await stepDrainUntilSettledOrHeld();

    // All four rows stay held in session_input_queue with zero chat failure notices.
    expect(failureNoticeEntries(transcriptPath)).toHaveLength(0);
    const heldRows = readQueueRows(WORKER_CHAT_KEY).filter((row) => Boolean(row.delivery_issue));
    expect(heldRows).toHaveLength(4);
    expect(heldRows.map((row) => String(row.idempotency_key))).toEqual(
      expect.arrayContaining(["keep-held-undo-1", "keep-held-deferred-2", "keep-held-unread-notice-3"]),
    );

    // Unread notice and answered entry with held answer stay unread in Waiting with not_delivered.
    expect(getOperatorRequest(unreadNotice.requestId)?.unread).toBe(true);
    expect(getOperatorRequest(askAnswer.requestId)?.unread).toBe(true);
    expect((await callOperatorRpc("operator.inboxThreadAll", { id: unreadNotice.requestId })).payload).toMatchObject({
      conversationState: "not_delivered",
    });
    expect((await callOperatorRpc("operator.inboxThreadAll", { id: askAnswer.requestId })).payload).toMatchObject({
      conversationState: "not_delivered",
    });
  });
});

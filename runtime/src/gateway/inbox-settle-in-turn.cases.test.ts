/**
 * Coverage for every required invariant of mid-turn Inbox entry settlement:
 *
 * 1. Native turn with a live passive writer + held reply: settles immediately
 *    before the turn ends without waiting on the lane, preserves all five
 *    parallel tool calls' transcript pairing (no synthetic toolResult flush,
 *    linear parentId chain, cardOnly omitted from model context).
 * 2. Settling without a passive writer (turn just starting or coding app) across
 *    every settlement path (closed, withdrawn, dismissed, timed out, and waiting
 *    outage replies): never waits on the calling turn, finishes write+cancel in
 *    the background once the lane frees.
 * 3. Fresh waiting replies (attempts 0, not held, not waiting out an outage) are
 *    never cancelled when an entry settles and arrive as their own turn afterwards.
 * 4. Never lost, never both reported as undelivered and delivered:
 *    - Retrying a held reply before a deferred background settlement runs skips
 *      both the failure notice and cancellation so the reply delivers once.
 *    - A failed transcript append on a readable transcript keeps the held row
 *      intact until a later write succeeds.
 * 5. Fresh replies queued across settlement (answered, dismissed, closed) that
 *    later fail terminally write their words to the chat notice and drop their
 *    queue rows without resurfacing in Waiting.
 * 6. Two-reply flow: Reply #1 settles the entry mid-turn as answered while
 *    Reply #2 stays queued, and Reply #2 then fails terminally and shows its
 *    words plainly in the chat's failure notice.
 */

import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { createModelFallbackFailureError } from "../agents/model-fallback-failure.js";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { createEmbeddedRunQueueHandle } from "../agents/pi-embedded-runner/run/queue-handle.js";
import {
  __testing as runsTesting,
  clearActiveEmbeddedRun,
  setActiveEmbeddedRun,
} from "../agents/pi-embedded-runner/runs.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { createGatewaySessionInputDeliveryService } from "../agents/session-input/gateway.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import { repairToolUseResultPairing } from "../agents/session-transcript-repair.js";
import { prepareSystemMessagesForModel } from "../agents/system-message-context.js";
import { __clearAllowlistCache } from "../agents/tools/policy/allowlist.js";
import {
  noteOperatorInboxRowHeld,
  noteOperatorInboxRowSettled,
  noteOperatorInboxRowWaiting,
  observeOperatorReplyAssistantOutput,
  resetOperatorConversationStateForTests,
  syncOperatorReplyTurnDispatch,
} from "../channels/operator/conversation-state.js";
import { answerOwnQuestionHere } from "../channels/operator/own-questions.js";
import {
  askOperator,
  cancelOperatorRequest,
  clearOperatorChannelAdapters,
  closeOperatorRequest,
  finalizeDuePendingDismissals,
  getOperatorRequest,
  reconcileHeldInboxRepliesOnBoot,
  stopOperatorDeadlineTimer,
  timeoutPastDeadline,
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
import {
  clearCommandLane,
  enqueueCommandInLane,
  resetAllLanes,
  setCommandLaneConcurrency,
} from "../process/command-queue.js";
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

const WORKER_CHAT_KEY = "agent:worker:chat:73333333-3333-4333-8333-333333333333";
const WORKER_SESSION_ID = "sid-worker-inbox-settle-cases";
const CATALOG = [{ id: "gpt-5.4", name: "GPT-5.4", provider: "openai", contextWindow: 128_000 }];

type MockAgentCommandOpts = {
  runId?: string;
  sessionKey?: string;
  message?: string;
  inputSystemEntry?: { type?: string; text?: string; data?: Record<string, unknown> };
};

type TranscriptRow = {
  type?: string;
  id?: string;
  parentId?: string | null;
  message?: AgentMessage & {
    content?: unknown;
    playerOneSystem?: { type?: string; data?: Record<string, unknown> };
  };
};

let env: ReturnType<typeof createA2aTestEnvironment>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService> | undefined;
let store: ReturnType<typeof createSessionInputQueueStore> | undefined;
let uninstallBridge: (() => void) | undefined;
let serviceLoggerWarn = vi.fn<(message: string) => void>();
let gatewayContext: GatewayRequestContext;
let fakeNow = Date.now();

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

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

function readTranscriptRows(filePath: string): TranscriptRow[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as TranscriptRow);
}

function failureNoticeRows(filePath: string): TranscriptRow[] {
  return readTranscriptRows(filePath).filter(
    (entry) => entry.type === "message" && entry.message?.playerOneSystem?.type === "session-input-failed",
  );
}

function buildServiceAndBridge(): ReturnType<typeof createGatewaySessionInputDeliveryService> {
  store = createSessionInputQueueStore(getPlayerOneDb());
  serviceLoggerWarn = vi.fn<(message: string) => void>();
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
    logger: { warn: serviceLoggerWarn, info: vi.fn(), debug: vi.fn() },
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

async function createHeldReply(question: string, replyWords: string, idempotencyKey: string): Promise<string> {
  const asked = await askOperator({
    question,
    source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    options: ["Yes", "No"],
  });
  state.agentCommand.mockRejectedValue(new Error("provider rejected context before start"));
  const res = await callOperatorRpc("operator.replyToRequest", {
    requestId: asked.requestId,
    message: replyWords,
    idempotencyKey,
  });
  expect(res.ok).toBe(true);
  await stepDrainUntilSettledOrHeld();
  expect(
    readQueueRows(WORKER_CHAT_KEY).some((row) => row.idempotency_key === idempotencyKey && Boolean(row.delivery_issue)),
  ).toBe(true);
  return asked.requestId;
}

async function runWithTimeout<T>(work: Promise<T>, ms = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      work.then((value) => ({ ok: true as const, value })),
      new Promise<{ ok: false }>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false }), ms);
      }),
    ]);
    if (!result.ok) {
      throw new Error(`timed out after ${ms}ms waiting on session lane`);
    }
    return result.value;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function registerActivePassiveWriter(sessionId: string, sessionKey: string, sessionManager: SessionManager) {
  const fakeSession = {
    isStreaming: true,
    agent: { state: { isStreaming: true, messages: [] }, steer: vi.fn() },
    steer: vi.fn(async () => {}),
    sessionManager,
  } as unknown as AgentSession;
  const handle = createEmbeddedRunQueueHandle({
    session: fakeSession,
    isCompacting: () => false,
    abort: () => {},
    origin: { provider: "webchat" },
    runAbortSignal: new AbortController().signal,
    runId: "run-passive-1",
  });
  setActiveEmbeddedRun(sessionId, handle, sessionKey, "worker");
  return handle;
}

beforeEach(() => {
  fakeNow = Date.now();
  state.agentCommand.mockReset();
  runsTesting.resetActiveEmbeddedRuns();
  env = createA2aTestEnvironment("inbox-settle-cases-");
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
  runsTesting.resetActiveEmbeddedRuns();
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

describe("mid-turn Inbox settlement invariants", () => {
  it("writes a held reply notice immediately via the active run's passive writer without breaking five parallel tool calls' pairing", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);
    const requestId = await createHeldReply(
      "Deploy the staging build?",
      "Keep these held words safe.",
      "held-passive-writer-1",
    );

    const sessionManager = guardSessionManager(SessionManager.open(transcriptPath), {
      sessionKey: WORKER_CHAT_KEY,
    });
    sessionManager.appendMessage({ role: "user", content: "please settle it", timestamp: 1 });
    const toolCallIds = ["tc-1", "tc-2", "tc-3", "tc-4", "tc-5"];
    sessionManager.appendMessage({
      role: "assistant",
      content: toolCallIds.map((id, idx) => ({
        type: "toolCall" as const,
        id,
        name: idx === 0 ? "questions" : "teammate_send",
        arguments: {},
      })),
      api: "openai-responses",
      provider: "player-one",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 2,
    });

    const lane = resolveSessionLane(WORKER_CHAT_KEY);
    setCommandLaneConcurrency(lane, 1);
    const turnGate = createDeferred();
    const handle = registerActivePassiveWriter(WORKER_SESSION_ID, WORKER_CHAT_KEY, sessionManager);
    const turnTask = enqueueCommandInLane(lane, async () => {
      await turnGate.promise;
    });

    try {
      const settled = await runWithTimeout(
        answerOwnQuestionHere({
          requestId,
          sessionKey: WORKER_CHAT_KEY,
          answer: "Yes",
        }),
      );
      expect(settled).toMatchObject({ ok: true, answer: "Yes" });

      // Notice written and held row dropped BEFORE the turn ends.
      expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);
      expect(readReceipt(WORKER_CHAT_KEY, "held-passive-writer-1")?.outcome).toBe("dropped");
      const midTurnNotices = failureNoticeRows(transcriptPath);
      expect(midTurnNotices).toHaveLength(1);
      expect(JSON.stringify(midTurnNotices[0]?.message?.content)).toContain("Keep these held words safe.");

      // Guard did not flush synthetic toolResults while the five calls are still running.
      const midTurnToolResults = readTranscriptRows(transcriptPath).filter(
        (row) => row.type === "message" && row.message?.role === "toolResult",
      );
      expect(midTurnToolResults).toHaveLength(0);

      // Now all five parallel tool results and the final assistant reply land.
      const resultIds = toolCallIds.map((id, idx) =>
        sessionManager.appendMessage({
          role: "toolResult",
          toolCallId: id,
          toolName: idx === 0 ? "questions" : "teammate_send",
          content: [{ type: "text", text: `ok-${id}` }],
          isError: false,
          timestamp: 10 + idx,
        }),
      );
      const replyId = sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "All five calls finished." }],
        api: "openai-responses",
        provider: "player-one",
        model: "test",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 20,
      });

      clearActiveEmbeddedRun(WORKER_SESSION_ID, handle, WORKER_CHAT_KEY);
      turnGate.resolve();
      await turnTask;

      // Parent chain stays linear (no fork) and model replay pairs all five tool results cleanly.
      const rows = readTranscriptRows(transcriptPath);
      const noticeRow = failureNoticeRows(transcriptPath)[0];
      const firstResultRow = rows.find((row) => row.id === resultIds[0]);
      const replyRow = rows.find((row) => row.id === replyId);
      expect(firstResultRow?.parentId).toBe(noticeRow?.id);
      expect(replyRow?.parentId).toBe(resultIds[4]);

      const allMessages = rows.filter((row) => row.type === "message" && row.message).map((row) => row.message!);
      const forModel = prepareSystemMessagesForModel(allMessages);
      expect(
        forModel.some(
          (msg) => (msg as { playerOneSystem?: { type?: string } }).playerOneSystem?.type === "session-input-failed",
        ),
      ).toBe(false);
      const repaired = repairToolUseResultPairing(forModel);
      expect(repaired.added).toHaveLength(0);
      expect(repaired.droppedDuplicateCount).toBe(0);
      expect(
        repaired.messages
          .filter((msg) => msg.role === "toolResult")
          .map((msg) => (msg as { toolCallId: string }).toolCallId),
      ).toEqual(toolCallIds);
    } finally {
      clearActiveEmbeddedRun(WORKER_SESSION_ID, handle, WORKER_CHAT_KEY);
      turnGate.resolve();
      await turnTask;
    }
  });

  it("never waits on a busy lane without a passive writer across close, withdraw, dismiss, timeout, and outage-waiting rows", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);

    const closeReqId = await createHeldReply("Close entry?", "Held words before mid-turn close.", "held-close-1");
    const withdrawReqId = await createHeldReply(
      "Withdraw entry?",
      "Held words before mid-turn withdraw.",
      "held-withdraw-1",
    );
    const dismissReqId = await createHeldReply(
      "Dismiss entry?",
      "Held words before mid-turn dismiss.",
      "held-dismiss-1",
    );
    const timeoutReqId = await createHeldReply(
      "Timeout entry?",
      "Held words before mid-turn timeout.",
      "held-timeout-1",
    );

    // Also add an outage-waiting reply (cooldownUntil = 0, no delivery_issue).
    const outageAsk = await askOperator({
      question: "Outage entry?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    state.agentCommand.mockRejectedValue(
      createModelFallbackFailureError({
        message: "All models failed (1): openai/gpt-5.4: Model unavailable on account",
        attempts: [
          {
            provider: "openai",
            model: "gpt-5.4",
            error: "Model unavailable on account",
            reason: "model_unavailable_on_account",
            status: 503,
            dispatched: true,
          },
        ],
        availableProviderIds: ["openai"],
        fallbackConfigured: false,
        requestedRef: "openai/gpt-5.4",
      }),
    );
    await callOperatorRpc("operator.replyToRequest", {
      requestId: outageAsk.requestId,
      message: "Waiting outage words before close.",
      idempotencyKey: "waiting-outage-close-1",
    });
    service!.start();
    await service!.drainNow();
    await service!.waitForIdle();
    expect(
      readQueueRows(WORKER_CHAT_KEY).some(
        (row) => row.idempotency_key === "waiting-outage-close-1" && row.cooldown_until === 0 && !row.delivery_issue,
      ),
    ).toBe(true);

    // Stop the background drainer so tell-chat notices from dismiss/timeout do not race with assertions.
    service!.stop();

    // Backdate timeoutReqId's deadline relative to Date.now() so timeoutPastDeadline settles it.
    getOrchestrationDb()
      .prepare("UPDATE operator_requests SET deadline = ? WHERE id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), timeoutReqId);

    const lane = resolveSessionLane(WORKER_CHAT_KEY);
    setCommandLaneConcurrency(lane, 1);
    const turnGate = createDeferred();
    const turnTask = enqueueCommandInLane(lane, async () => {
      await turnGate.promise;
    });

    try {
      // Every settlement path returns immediately even though the lane is held with NO passive writer.
      const closed = await runWithTimeout(
        closeOperatorRequest({
          requestId: closeReqId,
          outcome: "Handled elsewhere",
          closedBySessionKey: WORKER_CHAT_KEY,
        }),
      );
      expect(closed.ok).toBe(true);

      const withdrawn = await runWithTimeout(
        cancelOperatorRequest({
          requestId: withdrawReqId,
          reason: "No longer needed",
          withdrawnBySessionKey: WORKER_CHAT_KEY,
        }),
      );
      expect(withdrawn.ok).toBe(true);

      const dismissed = await runWithTimeout(
        callOperatorRpc("operator.dismissRequest", { requestId: dismissReqId, undoWindowMs: 0 }),
      );
      expect(dismissed.ok).toBe(true);
      await runWithTimeout(finalizeDuePendingDismissals());

      const timedOut = await runWithTimeout(timeoutPastDeadline());
      expect(timedOut.timedOut).toBe(1);

      const outageClosed = await runWithTimeout(
        closeOperatorRequest({
          requestId: outageAsk.requestId,
          outcome: "Closed during outage wait",
          closedBySessionKey: WORKER_CHAT_KEY,
        }),
      );
      expect(outageClosed.ok).toBe(true);

      // Nothing written yet while the lane is still held.
      expect(failureNoticeRows(transcriptPath)).toHaveLength(0);
    } finally {
      turnGate.resolve();
      await turnTask;
    }

    // Drain the lane so all deferred background settlements finish cleanly.
    await enqueueCommandInLane(lane, async () => {});

    const settledKeys = new Set([
      "held-close-1",
      "held-withdraw-1",
      "held-dismiss-1",
      "held-timeout-1",
      "waiting-outage-close-1",
    ]);
    expect(
      readQueueRows(WORKER_CHAT_KEY).filter(
        (row) => typeof row.idempotency_key === "string" && settledKeys.has(row.idempotency_key),
      ),
    ).toHaveLength(0);
    const noticeTexts = failureNoticeRows(transcriptPath).map((row) => JSON.stringify(row.message?.content));
    for (const expectedWords of [
      "Held words before mid-turn close.",
      "Held words before mid-turn withdraw.",
      "Held words before mid-turn dismiss.",
      "Held words before mid-turn timeout.",
      "Waiting outage words before close.",
    ]) {
      expect(noticeTexts.some((text) => text.includes(expectedWords))).toBe(true);
    }
    for (const key of settledKeys) {
      expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("dropped");
    }
  });

  it("keeps fresh waiting replies (attempts 0, not held, not waiting out an outage) queued across settlement and delivers them afterwards", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);
    const ask1 = await askOperator({
      question: "First open entry?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    const ask2 = await askOperator({
      question: "Second open entry?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });

    // Queue fresh replies while service is stopped so both sit at attempts = 0.
    service!.stop();
    await callOperatorRpc("operator.replyToRequest", {
      requestId: ask1.requestId,
      message: "Fresh reply waiting before close.",
      idempotencyKey: "fresh-reply-close-1",
    });
    await callOperatorRpc("operator.replyToRequest", {
      requestId: ask2.requestId,
      message: "Fresh reply waiting before withdraw.",
      idempotencyKey: "fresh-reply-withdraw-2",
    });

    const lane = resolveSessionLane(WORKER_CHAT_KEY);
    setCommandLaneConcurrency(lane, 1);
    const turnGate = createDeferred();
    const turnTask = enqueueCommandInLane(lane, async () => {
      await turnGate.promise;
    });

    try {
      expect(
        (
          await runWithTimeout(
            closeOperatorRequest({
              requestId: ask1.requestId,
              outcome: "Closed",
              closedBySessionKey: WORKER_CHAT_KEY,
            }),
          )
        ).ok,
      ).toBe(true);
      expect(
        (
          await runWithTimeout(
            cancelOperatorRequest({
              requestId: ask2.requestId,
              reason: "Withdrawn",
              withdrawnBySessionKey: WORKER_CHAT_KEY,
            }),
          )
        ).ok,
      ).toBe(true);
    } finally {
      turnGate.resolve();
      await turnTask;
    }

    await enqueueCommandInLane(lane, async () => {});

    // Neither fresh reply was cancelled or reported as failed.
    expect(readQueueRows(WORKER_CHAT_KEY).map((r) => r.idempotency_key)).toEqual([
      "fresh-reply-close-1",
      "fresh-reply-withdraw-2",
    ]);
    expect(failureNoticeRows(transcriptPath)).toHaveLength(0);

    // Once the service resumes, both arrive as their own turns.
    const delivered: string[] = [];
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      const replyText = opts.inputSystemEntry?.data?.replyText;
      delivered.push(typeof replyText === "string" ? replyText : "");
      observeOperatorReplyAssistantOutput({
        sessionKey: opts.sessionKey ?? WORKER_CHAT_KEY,
        runId: opts.runId,
        text: "Done.",
      });
    });
    await stepDrainUntilSettledOrHeld();

    expect(delivered).toEqual(["Fresh reply waiting before close.", "Fresh reply waiting before withdraw."]);
    expect(readReceipt(WORKER_CHAT_KEY, "fresh-reply-close-1")?.outcome).toBe("processed");
    expect(readReceipt(WORKER_CHAT_KEY, "fresh-reply-withdraw-2")?.outcome).toBe("processed");
    expect(failureNoticeRows(transcriptPath)).toHaveLength(0);
  });

  it("never reports a retried reply as undelivered when retried before a deferred settlement write runs", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);

    const retryReqId = await createHeldReply(
      "Retry race entry?",
      "Retried before deferred write ran.",
      "held-retry-race-1",
    );
    service!.stop();
    const lane = resolveSessionLane(WORKER_CHAT_KEY);
    setCommandLaneConcurrency(lane, 1);
    const turnGate = createDeferred();
    const turnTask = enqueueCommandInLane(lane, async () => {
      await turnGate.promise;
    });

    try {
      const settled = await runWithTimeout(
        answerOwnQuestionHere({
          requestId: retryReqId,
          sessionKey: WORKER_CHAT_KEY,
          answer: "Yes",
        }),
      );
      expect(settled.ok).toBe(true);

      // Operator clicks Try again BEFORE the busy lane frees.
      const retried = await callOperatorRpc("operator.retryHeldReply", {
        requestId: retryReqId,
        idempotencyKey: "held-retry-race-1",
      });
      expect(retried.ok).toBe(true);
    } finally {
      turnGate.resolve();
      await turnTask;
    }

    // Let the deferred settlement task run inside the now-free lane.
    await enqueueCommandInLane(lane, async () => {});

    // shouldWrite saw the row is no longer held: no failure notice, row still queued to deliver!
    expect(failureNoticeRows(transcriptPath)).toHaveLength(0);
    expect(readQueueRows(WORKER_CHAT_KEY).map((r) => r.idempotency_key)).toEqual(["held-retry-race-1"]);

    const delivered: string[] = [];
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      const replyText = opts.inputSystemEntry?.data?.replyText;
      delivered.push(typeof replyText === "string" ? replyText : "");
      observeOperatorReplyAssistantOutput({
        sessionKey: opts.sessionKey ?? WORKER_CHAT_KEY,
        runId: opts.runId,
        text: "Delivered after retry.",
      });
    });
    await stepDrainUntilSettledOrHeld();

    expect(delivered).toEqual(["Retried before deferred write ran."]);
    expect(readReceipt(WORKER_CHAT_KEY, "held-retry-race-1")?.outcome).toBe("processed");
    expect(failureNoticeRows(transcriptPath)).toHaveLength(0);
  });

  it("keeps a held row intact when a deferred settlement append fails on a readable transcript, and settles it once writable", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);

    const failReqId = await createHeldReply(
      "Transcript write fail entry?",
      "Must survive failed transcript write.",
      "held-write-fail-2",
    );
    service!.stop();

    const lane = resolveSessionLane(WORKER_CHAT_KEY);
    setCommandLaneConcurrency(lane, 1);
    const resolvedTranscript = path.resolve(transcriptPath);
    const realOpenSync = fs.openSync;
    let blockedAppendAttempts = 0;
    const openSyncSpy = vi.spyOn(fs, "openSync").mockImplementation((...args) => {
      const [targetPath, flags] = args;
      const isWriteFlag =
        typeof flags === "number"
          ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== 0
          : typeof flags === "string" && /[wa+]/u.test(flags);
      if (typeof targetPath === "string" && path.resolve(targetPath) === resolvedTranscript && isWriteFlag) {
        blockedAppendAttempts += 1;
        throw Object.assign(new Error("ENOSPC: simulated transcript append failure"), { code: "ENOSPC" });
      }
      return realOpenSync(...args);
    });

    const appendWarningLogged = createDeferred();
    serviceLoggerWarn.mockImplementation((message) => {
      if (message.includes("could not be appended (keeping row)")) {
        appendWarningLogged.resolve();
      }
    });

    const turnGate = createDeferred();
    const turnTask = enqueueCommandInLane(lane, async () => {
      await turnGate.promise;
    });
    try {
      const closed = await runWithTimeout(
        closeOperatorRequest({
          requestId: failReqId,
          outcome: "Closed while transcript append fails",
          closedBySessionKey: WORKER_CHAT_KEY,
        }),
      );
      expect(closed.ok).toBe(true);
      turnGate.resolve();
      await turnTask;
      await enqueueCommandInLane(lane, async () => {});
      await runWithTimeout(appendWarningLogged.promise);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    } finally {
      turnGate.resolve();
      await turnTask;
      openSyncSpy.mockRestore();
      serviceLoggerWarn.mockReset();
    }

    // The transcript remained readable (so replay scan completed cleanly) while the append failed:
    // the row stays intact in the queue, never lost.
    expect(blockedAppendAttempts).toBe(1);
    expect(failureNoticeRows(transcriptPath)).toHaveLength(0);
    expect(readQueueRows(WORKER_CHAT_KEY).map((r) => r.idempotency_key)).toEqual(["held-write-fail-2"]);
    expect(readReceipt(WORKER_CHAT_KEY, "held-write-fail-2")).toBeUndefined();

    // Once writable again, settling writes the notice and drops the row cleanly.
    expect(await service!.settleHeldInboxItemsForEntry({ requestId: failReqId })).toBe(1);
    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);
    expect(readReceipt(WORKER_CHAT_KEY, "held-write-fail-2")?.outcome).toBe("dropped");
    expect(
      failureNoticeRows(transcriptPath).some((row) =>
        JSON.stringify(row.message?.content).includes("Must survive failed transcript write."),
      ),
    ).toBe(true);
    expect(getOperatorRequest(failReqId)?.status).toBe("closed");
  });

  it("writes the chat failure notice and drops the row when a fresh reply kept across settlement (answered, dismissed, closed) later fails terminally", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);

    const askAnswered = await askOperator({
      question: "Answered before reply fails?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      options: ["Yes", "No"],
    });
    const askDismissed = await askOperator({
      question: "Dismissed before reply fails?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    const askClosed = await askOperator({
      question: "Closed before reply fails?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });

    // Queue fresh replies (attempts = 0) while the service is stopped.
    service!.stop();
    const cases = [
      { id: askAnswered.requestId, key: "late-fail-answered-1", words: "Fresh words on answered entry." },
      { id: askDismissed.requestId, key: "late-fail-dismissed-2", words: "Fresh words on dismissed entry." },
      { id: askClosed.requestId, key: "late-fail-closed-3", words: "Fresh words on closed entry." },
    ];
    for (const item of cases) {
      expect(
        (
          await callOperatorRpc("operator.replyToRequest", {
            requestId: item.id,
            message: item.words,
            idempotencyKey: item.key,
          })
        ).ok,
      ).toBe(true);
    }

    // Settle all three entries while the fresh replies stay queued.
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

    expect(getOperatorRequest(askAnswered.requestId)?.status).toBe("answered");
    expect(getOperatorRequest(askDismissed.requestId)?.status).toBe("dismissed");
    expect(getOperatorRequest(askClosed.requestId)?.status).toBe("closed");

    // Now the three fresh replies fail terminally before starting work.
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      if (opts.inputSystemEntry?.data?.event === "reply") {
        throw new Error("provider rejected context before start");
      }
    });
    await stepDrainUntilSettledOrHeld();
    await enqueueCommandInLane(resolveSessionLane(WORKER_CHAT_KEY), async () => {});

    // Every failed reply is settled to a chat failure notice and dropped from the queue.
    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);
    const notices = failureNoticeRows(transcriptPath);
    expect(notices).toHaveLength(cases.length);

    // None of the three settled entries resurfaces in Waiting (noticeUnread stays 0, even across boot reconcile).
    const waiting = await callOperatorRpc("operator.inboxListAll", { view: "waiting" });
    const waitingIds = (waiting.payload.requests as Array<Record<string, unknown>>).map((row) => row.id);
    for (const item of cases) {
      expect(readReceipt(WORKER_CHAT_KEY, item.key)?.outcome).toBe("dropped");
      const matched = notices.find((row) => JSON.stringify(row.message?.content).includes(item.words));
      expect(matched).toBeDefined();
      expect(matched?.message?.playerOneSystem?.data).toMatchObject({
        inboxKind: "reply",
        cardOnly: true,
      });
      expect(waitingIds).not.toContain(item.id);
      expect(getOperatorRequest(item.id)?.unread).toBeUndefined();
      const thread = await callOperatorRpc("operator.inboxThreadAll", { id: item.id });
      expect(thread.payload.heldReplies).toBeUndefined();
      expect(thread.payload.conversationState).not.toBe("not_delivered");
    }
    expect(reconcileHeldInboxRepliesOnBoot().restoredUnread).toBe(0);
  });

  it("shows the second reply's words in the chat notice when the first reply settles the entry as answered mid-turn and the second reply then fails for good", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);
    const asked = await askOperator({
      question: "Ship the release?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      options: ["Ship", "Hold"],
    });

    const firstTurnInLane = createDeferred();
    const secondReplyQueued = createDeferred();
    let settleResult: Awaited<ReturnType<typeof answerOwnQuestionHere>> | undefined;

    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      const replyText =
        typeof opts.inputSystemEntry?.data?.replyText === "string"
          ? opts.inputSystemEntry.data.replyText
          : (opts.message ?? "");
      if (replyText.includes("Second reply:")) {
        throw new Error("provider rejected context before start");
      }
      const sessionKey = opts.sessionKey ?? WORKER_CHAT_KEY;
      await enqueueCommandInLane(resolveSessionLane(sessionKey), async () => {
        firstTurnInLane.resolve();
        await secondReplyQueued.promise;
        settleResult = await answerOwnQuestionHere({
          requestId: asked.requestId,
          sessionKey,
          answer: "Ship",
        });
        observeOperatorReplyAssistantOutput({
          sessionKey,
          runId: opts.runId,
          text: "Shipped.",
        });
      });
    });

    service!.start();
    const firstReply = await callOperatorRpc("operator.replyToRequest", {
      requestId: asked.requestId,
      message: "First reply: go ahead and ship it.",
      idempotencyKey: "two-reply-late-fail-1",
    });
    expect(firstReply.ok).toBe(true);
    void service!.drainNow();

    try {
      await firstTurnInLane.promise;

      const secondReply = await callOperatorRpc("operator.replyToRequest", {
        requestId: asked.requestId,
        message: "Second reply: also post the release notes.",
        idempotencyKey: "two-reply-late-fail-2",
      });
      expect(secondReply.ok).toBe(true);
      expect(
        readQueueRows(WORKER_CHAT_KEY).some(
          (row) => row.idempotency_key === "two-reply-late-fail-2" && row.attempts === 0 && !row.delivery_issue,
        ),
      ).toBe(true);

      secondReplyQueued.resolve();
      await runWithTimeout(stepDrainUntilSettledOrHeld(), 5_000);
      await enqueueCommandInLane(resolveSessionLane(WORKER_CHAT_KEY), async () => {});
    } finally {
      secondReplyQueued.resolve();
    }

    expect(settleResult).toMatchObject({ ok: true, answer: "Ship" });
    expect(getOperatorRequest(asked.requestId)?.status).toBe("answered");
    expect(readReceipt(WORKER_CHAT_KEY, "two-reply-late-fail-1")?.outcome).toBe("processed");
    expect(readReceipt(WORKER_CHAT_KEY, "two-reply-late-fail-2")?.outcome).toBe("dropped");
    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);

    const notices = failureNoticeRows(transcriptPath);
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(notices[0]?.message?.content)).toContain("Second reply: also post the release notes.");
    expect(notices[0]?.message?.playerOneSystem?.data).toMatchObject({
      inboxKind: "reply",
      cardOnly: true,
    });

    const thread = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(thread.payload.heldReplies).toBeUndefined();
    expect(thread.payload.conversationState).not.toBe("not_delivered");
    const waiting = await callOperatorRpc("operator.inboxListAll", { view: "waiting" });
    const waitingIds = (waiting.payload.requests as Array<Record<string, unknown>>).map((row) => row.id);
    expect(waitingIds).not.toContain(asked.requestId);
  });
});

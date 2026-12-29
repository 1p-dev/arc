/**
 * End-to-end tests for safe session-input retries through the real durable
 * queue (`createGatewaySessionInputDeliveryService`), real `agent` /
 * `agent.wait` handlers, real `context.dedupe`, and real SQLite `1p.db`:
 *
 * 1. Failed BEFORE anything started (no tool call, no visible answer): retries
 *    and succeeds on Attempt 2 for an Inbox answer, a message between agents,
 *    a timer, a scheduled task's alert, and a thinking-only turn.
 * 2. Failed AFTER a tool call: NOT repeated (1 run only), even on a rate limit;
 *    the person (and the sending agent for teammate messages) is told that it
 *    stopped partway.
 * 3. Failed AFTER part of a visible answer: NOT repeated (1 run only); the
 *    person (and sending agent) is told that it stopped partway.
 * 4. Usage limit that resets later: waited out (cooldown wait or outage backoff),
 *    not tried three times in ten seconds, and succeeds when the limit lifts.
 * 5. Controls: direct non-queue `agent` RPC calls still return cached failed
 *    dedupe entries, and a succeeded run is never run twice.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { createModelFallbackFailureError } from "../agents/model-fallback-failure.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { createGatewaySessionInputDeliveryService } from "../agents/session-input/gateway.js";
import { createSessionInputQueueStore, markHarnessPromptPending } from "../agents/session-input/store.js";
import { __clearAllowlistCache } from "../agents/tools/policy/allowlist.js";
import { resetOperatorConversationStateForTests } from "../channels/operator/conversation-state.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import { installOperatorChatBridge, operatorRequestTurnInput } from "../channels/operator/request-entries.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { isAgentRunWorkWatched, noteAgentRunWorkStarted } from "../infra/agent-run-work.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../notifications/index.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../plugins/runtime/index.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { createChatRunState } from "./server-chat.js";
import { DEDUPE_TTL_MS } from "./server-constants.js";
import { agentHandlers } from "./server-methods/agent.js";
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

const WORKER_CHAT_KEY = "agent:worker:chat:11111111-1111-4111-8111-111111111111";
const SUBAGENT_CHAT_KEY = "agent:worker:subagent:22222222-2222-4222-8222-222222222222";
const SENDER_CHAT_KEY = "agent:lead:chat:33333333-3333-4333-8333-333333333333";
const WORKER_SESSION_ID = "sid-worker-safe-retry";
const SUBAGENT_SESSION_ID = "sid-subagent-safe-retry";
const SENDER_SESSION_ID = "sid-sender-safe-retry";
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

function readQueueRows(sessionKey?: string) {
  const db = getPlayerOneDb();
  const sql = sessionKey
    ? "SELECT delivery_id, session_key, idempotency_key, input_kind, attempts, available_at, cooldown_until, last_error FROM session_input_queue WHERE session_key = ?"
    : "SELECT delivery_id, session_key, idempotency_key, input_kind, attempts, available_at, cooldown_until, last_error FROM session_input_queue";
  return (sessionKey ? db.prepare(sql).all(sessionKey) : db.prepare(sql).all()) as Array<Record<string, unknown>>;
}

function readReceipt(sessionKey: string, idempotencyKey: string) {
  return getPlayerOneDb()
    .prepare(
      "SELECT session_key, idempotency_key, delivery_id, outcome FROM session_input_receipts WHERE session_key = ? AND idempotency_key = ?",
    )
    .get(sessionKey, idempotencyKey) as { outcome?: string } | undefined;
}

function readTranscriptEntries(filePath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function readFailureNotices(filePath: string) {
  return readTranscriptEntries(filePath)
    .map(
      (row) =>
        row.message as
          | { content?: unknown; playerOneSystem?: { type?: string; data?: Record<string, unknown> } }
          | undefined,
    )
    .filter((msg) => msg?.playerOneSystem?.type === "session-input-failed");
}

function makeRateLimitError(params?: { retryAfterMs?: number }) {
  const nowWall = Date.now();
  return createModelFallbackFailureError({
    message: "All models failed (1): openai/gpt-5.4: Rate limit reached",
    attempts: [
      {
        provider: "openai",
        model: "gpt-5.4",
        error: "Rate limit reached",
        reason: "rate_limit",
        status: 429,
        dispatched: true,
        ...(params?.retryAfterMs ? { until: nowWall + params.retryAfterMs } : {}),
      },
    ],
    availableProviderIds: ["openai"],
    fallbackConfigured: false,
    requestedRef: "openai/gpt-5.4",
    ...(params?.retryAfterMs ? { retryAfterMs: params.retryAfterMs } : {}),
  });
}

async function stepDrain(options?: { maxRounds?: number; sweepDedupe?: boolean }) {
  const maxRounds = options?.maxRounds ?? 15;
  service?.start();
  for (let round = 0; round < maxRounds; round += 1) {
    await service?.drainNow();
    await service?.waitForIdle();
    const active = readQueueRows();
    if (active.length === 0) {
      return;
    }
    const earliest = Math.min(...active.map((row) => Number(row.available_at ?? fakeNow)));
    fakeNow = earliest > fakeNow ? earliest + 10 : fakeNow + 6_000;
    if (options?.sweepDedupe) {
      for (const [k, v] of gatewayContext.dedupe) {
        if (fakeNow - v.ts > DEDUPE_TTL_MS) {
          gatewayContext.dedupe.delete(k);
        }
      }
    }
  }
}

async function enqueueInboxAnswer(sessionKey: string, answer = "Approve"): Promise<string> {
  const asked = await askOperator({
    question: "Deploy release to staging?",
    options: ["Approve", "Hold"],
    source: { kind: "agent", agentId: "worker", sessionKey },
    urgency: "normal",
  });
  const responded = await respondToOperatorRequest({
    requestId: asked.requestId,
    answer,
    via: "in-app",
    answeredAsOperator: true,
  });
  expect(responded.ok).toBe(true);
  return `operator-request:${asked.requestId}:answered:${sessionKey}`;
}

async function enqueueTeammateMessage(sessionKey: string, idempotencyKey: string) {
  if (!service) {
    throw new Error("service not initialized");
  }
  const receipt = await service.deliver({
    sessionKey,
    idempotencyKey,
    input: {
      kind: "user",
      text: "Check the staging build logs.",
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: SENDER_CHAT_KEY,
        sourceTool: "teammate_send",
      },
      teamChat: {
        record: {
          threadId: "thread-safe-retry",
          replyId: `reply-${idempotencyKey}`,
          deliveryMode: "wake",
          direction: "incoming",
          fromAgentId: "lead",
          fromSessionKey: SENDER_CHAT_KEY,
          toAgentId: "worker",
          toSessionKey: sessionKey,
          headline: "Check staging build",
        },
      },
    },
  });
  // Without relying on the embedded user-row persistence hold:
  // mark the queued prompt unsent until the turn actually runs, as a harness turn does.
  markHarnessPromptPending(getPlayerOneDb(), { sessionKey, idempotencyKey, pending: true });
  return receipt;
}

async function enqueueTimerCallback(sessionKey: string, idempotencyKey: string) {
  if (!service) {
    throw new Error("service not initialized");
  }
  return await service.deliver({
    sessionKey,
    idempotencyKey,
    input: {
      kind: "system",
      type: "timer-callback",
      text: "Scheduled check: verify staging status.",
      data: { source: "timer", timerId: "timer-1", setBy: "agent" },
    },
  });
}

async function enqueueScheduledTaskAlert(sessionKey: string, idempotencyKey: string) {
  if (!service) {
    throw new Error("service not initialized");
  }
  return await service.deliver({
    sessionKey,
    idempotencyKey,
    input: {
      kind: "system",
      type: "scheduled-task-alert",
      severity: "warn",
      text: "Scheduled task 'Nightly sync' failed.",
      data: { source: "cron-owner-notice", jobId: "job-1", jobName: "Nightly sync", outcome: "failed" },
    },
  });
}

function noticeContentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : "",
      )
      .join("\n");
  }
  return "";
}

type DeliveryKind = "inbox-answer" | "teammate-message" | "timer" | "scheduled-task-alert";

async function enqueueKind(kind: DeliveryKind, sessionKey: string, key: string): Promise<string> {
  switch (kind) {
    case "inbox-answer":
      return await enqueueInboxAnswer(sessionKey, "Approve");
    case "teammate-message":
      await enqueueTeammateMessage(sessionKey, key);
      return key;
    case "timer":
      await enqueueTimerCallback(sessionKey, key);
      return key;
    case "scheduled-task-alert":
      await enqueueScheduledTaskAlert(sessionKey, key);
      return key;
  }
}

beforeEach(() => {
  fakeNow = Date.now();
  state.agentCommand.mockReset();
  env = createA2aTestEnvironment("safe-retry-");
  setOrchestrationDbPathForTests(path.join(env.directory, "orchestration.db"));
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  fs.writeFileSync(
    path.join(env.directory, "1p.json"),
    JSON.stringify({
      agents: {
        list: [
          { id: "main", default: true },
          { id: "worker", name: "Worker" },
          { id: "lead", name: "Lead" },
        ],
      },
    }),
    "utf8",
  );
  clearConfigCache();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  getOrchestrationDb();
  clearOperatorChannelAdapters();
  resetOperatorConversationStateForTests();
  clearNotificationChannelsForTests();
  registerNotificationChannel(
    createWebUiNotificationChannel({ emitAlert: () => undefined, hasConnectedBrowser: () => false }),
  );
  setOperatorConfigReader(() => ({
    channels: {},
    routing: { default: ["in-app"], normal: ["in-app"], urgent: ["in-app"], low: ["in-app"] },
  }));
  setOperatorOutboundSender(async () => ({ ok: true }));

  gatewayContext = makeGatewayContext();
  setFallbackGatewayContextResolver(() => gatewayContext);

  store = createSessionInputQueueStore(getPlayerOneDb());
  service = createGatewaySessionInputDeliveryService({
    store,
    now: () => fakeNow,
    processStartedAt: fakeNow - 60_000,
    maxAttempts: 3,
    retryDelayMs: (attempt) => (attempt === 1 ? 1_000 : 5_000),
    pollIntervalMs: 60_000,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    subagent: {
      waitForRun: async ({ runId, timeoutMs }) => await waitForAgentRun(runId, timeoutMs ?? 5_000),
    },
    runFromStoredAuthority: runGatewaySubagentFromSessionInput,
  });
  setGatewaySessionInputRuntime(createGatewayBoundSessionInputRuntime(service));

  uninstallBridge = installOperatorChatBridge({
    appendPassive: async () => undefined,
    deliverTurn: async (params) => {
      if (!service) {
        throw new Error("service not initialized");
      }
      return await service.deliver({
        sessionKey: params.sessionKey,
        idempotencyKey: params.idempotencyKey,
        steerMode: params.steerMode,
        input: operatorRequestTurnInput(params.input),
      });
    },
    chatTitle: () => "Worker chat",
  });
});

afterEach(() => {
  uninstallBridge?.();
  uninstallBridge = undefined;
  clearGatewaySessionInputRuntime();
  service?.stop();
  service = undefined;
  store = undefined;
  setFallbackGatewayContextResolver(() => undefined);
  stopOperatorDeadlineTimer();
  clearOperatorChannelAdapters();
  resetOperatorConversationStateForTests();
  clearNotificationChannelsForTests();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
});

describe("session-input safe retries across message kinds", () => {
  const KINDS: readonly DeliveryKind[] = ["inbox-answer", "teammate-message", "timer", "scheduled-task-alert"];

  it.each(KINDS)(
    "retries and succeeds on attempt 2 when %s fails BEFORE any tool call or visible answer",
    async (kind) => {
      const workerTranscript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
      await seedChat(SENDER_CHAT_KEY, SENDER_SESSION_ID, "lead");

      let workerCalls = 0;
      state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
        if (opts.sessionKey !== WORKER_CHAT_KEY) {
          return { payloads: [] };
        }
        workerCalls += 1;
        if (workerCalls === 1) {
          throw new Error("temporary network reset before turn began");
        }
        return { payloads: [{ text: "Handled on attempt 2." }] };
      });

      const key = await enqueueKind(kind, WORKER_CHAT_KEY, `before-anything-${kind}`);
      await stepDrain();

      expect(workerCalls).toBe(2);
      expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("processed");
      expect(readFailureNotices(workerTranscript)).toEqual([]);
    },
  );

  it("still retries when attempt 1 only emitted thinking (no tool call and no visible answer)", async () => {
    const workerTranscript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");

    let calls = 0;
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      calls += 1;
      if (calls === 1) {
        if (opts.runId) {
          emitAgentEvent({ runId: opts.runId, stream: "thinking", data: { delta: "Let me plan..." } });
        }
        throw new Error("connection dropped during thinking");
      }
      return { payloads: [{ text: "Done." }] };
    });

    const key = await enqueueKind("timer", WORKER_CHAT_KEY, "thinking-only-timer");
    await stepDrain();

    expect(calls).toBe(2);
    expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("processed");
    expect(readFailureNotices(workerTranscript)).toEqual([]);
  });

  it.each(KINDS)(
    "does NOT repeat %s when attempt 1 fails AFTER a tool call, and tells the person or sending agent",
    async (kind) => {
      const workerTranscript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
      await seedChat(SENDER_CHAT_KEY, SENDER_SESSION_ID, "lead");

      let workerCalls = 0;
      const senderCalls: MockAgentCommandOpts[] = [];
      state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
        if (opts.sessionKey === SENDER_CHAT_KEY) {
          senderCalls.push(opts);
          return { payloads: [] };
        }
        workerCalls += 1;
        if (opts.runId) {
          emitAgentEvent({
            runId: opts.runId,
            stream: "tool",
            data: { phase: "start", name: "exec", toolCallId: "tool-1" },
          });
        }
        throw new Error("upstream failed after tool call");
      });

      const key = await enqueueKind(kind, WORKER_CHAT_KEY, `after-tool-${kind}`);
      await stepDrain();

      expect(workerCalls).toBe(1);
      expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("dropped");

      const notices = readFailureNotices(workerTranscript);
      expect(notices).toHaveLength(1);
      if (kind === "inbox-answer") {
        expect(notices[0]?.playerOneSystem?.data).toMatchObject({
          stoppedPartway: "tool",
          inboxKind: "answer",
          cardOnly: true,
        });
      } else {
        expect(notices[0]?.playerOneSystem?.data).toMatchObject({ stoppedPartway: "tool" });
      }
      expect(noticeContentText(notices[0]?.content).toLowerCase()).toContain("stopped partway");

      if (kind === "teammate-message") {
        expect(senderCalls).toHaveLength(1);
        expect(senderCalls[0]?.inputSystemEntry?.type).toBe("team-chat-undelivered");
        expect(senderCalls[0]?.inputSystemEntry?.data).toMatchObject({ stoppedPartway: "tool" });
        expect((senderCalls[0]?.inputSystemEntry?.text ?? "").toLowerCase()).toContain("stopped partway");
      }
    },
  );

  it.each(KINDS)(
    "does NOT repeat %s when attempt 1 fails AFTER part of a visible answer, and tells the person or sending agent",
    async (kind) => {
      const workerTranscript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
      await seedChat(SENDER_CHAT_KEY, SENDER_SESSION_ID, "lead");

      let workerCalls = 0;
      const senderCalls: MockAgentCommandOpts[] = [];
      state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
        if (opts.sessionKey === SENDER_CHAT_KEY) {
          senderCalls.push(opts);
          return { payloads: [] };
        }
        workerCalls += 1;
        if (opts.runId) {
          emitAgentEvent({
            runId: opts.runId,
            stream: "assistant",
            data: { delta: "I started checking the deployment", text: "I started checking the deployment" },
          });
        }
        throw new Error("stream cut mid-answer");
      });

      const key = await enqueueKind(kind, WORKER_CHAT_KEY, `after-answer-${kind}`);
      await stepDrain();

      expect(workerCalls).toBe(1);
      expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("dropped");

      const notices = readFailureNotices(workerTranscript);
      expect(notices).toHaveLength(1);
      if (kind === "inbox-answer") {
        expect(notices[0]?.playerOneSystem?.data).toMatchObject({
          stoppedPartway: "answer",
          inboxKind: "answer",
          cardOnly: true,
        });
      } else {
        expect(notices[0]?.playerOneSystem?.data).toMatchObject({ stoppedPartway: "answer" });
      }
      expect(noticeContentText(notices[0]?.content).toLowerCase()).toContain("stopped partway");

      if (kind === "teammate-message") {
        expect(senderCalls).toHaveLength(1);
        expect(senderCalls[0]?.inputSystemEntry?.type).toBe("team-chat-undelivered");
        expect(senderCalls[0]?.inputSystemEntry?.data).toMatchObject({ stoppedPartway: "answer" });
        expect((senderCalls[0]?.inputSystemEntry?.text ?? "").toLowerCase()).toContain("stopped partway");
      }
    },
  );

  it("does NOT repeat a turn once unobservable execution started (CLI spawn or ACP prompt sent)", async () => {
    const workerTranscript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");

    let calls = 0;
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      calls += 1;
      noteAgentRunWorkStarted(opts.runId, "unobservable");
      throw new Error("CLI process exited unexpectedly");
    });

    const key = await enqueueKind("timer", WORKER_CHAT_KEY, "unobservable-cli-or-acp");
    await stepDrain();

    expect(calls).toBe(1);
    expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("dropped");
    const notices = readFailureNotices(workerTranscript);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.playerOneSystem?.data).toMatchObject({ stoppedPartway: "unobservable" });
    expect(noticeContentText(notices[0]?.content).toLowerCase()).toContain("stopped partway");
  });

  it("does NOT retry or wait out a rate limit if a tool call already ran", async () => {
    const workerTranscript = await seedChat(SUBAGENT_CHAT_KEY, SUBAGENT_SESSION_ID, "worker");

    let calls = 0;
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      calls += 1;
      if (opts.runId) {
        emitAgentEvent({
          runId: opts.runId,
          stream: "tool",
          data: { phase: "start", name: "write", toolCallId: "tool-write-1" },
        });
      }
      throw makeRateLimitError({ retryAfterMs: 2 * 60_000 });
    });

    const key = await enqueueKind("inbox-answer", SUBAGENT_CHAT_KEY, "rate-limit-after-tool");
    await stepDrain();

    expect(calls).toBe(1);
    expect(readReceipt(SUBAGENT_CHAT_KEY, key)?.outcome).toBe("dropped");
    expect(readFailureNotices(workerTranscript)[0]?.playerOneSystem?.data).toMatchObject({ stoppedPartway: "tool" });
  });

  it("waits out a usage limit with a known reset (<= 5 min, inside dedupe TTL) instead of failing in 10s", async () => {
    await seedChat(SUBAGENT_CHAT_KEY, SUBAGENT_SESSION_ID, "worker");

    let calls = 0;
    const resetInMs = 2 * 60_000;
    state.agentCommand.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        throw makeRateLimitError({ retryAfterMs: resetInMs });
      }
      return { payloads: [{ text: "Resumed after cooldown." }] };
    });

    const key = await enqueueKind("inbox-answer", SUBAGENT_CHAT_KEY, "cooldown-2m");
    service?.start();
    await service?.drainNow();
    await service?.waitForIdle();

    // After Attempt 1, row is parked on cooldown (not dead-lettered, not retried in 1s).
    const rowsAfter1 = readQueueRows(SUBAGENT_CHAT_KEY);
    expect(rowsAfter1).toHaveLength(1);
    expect(rowsAfter1[0]?.attempts).toBe(1);
    expect(Number(rowsAfter1[0]?.cooldown_until ?? 0)).toBeGreaterThan(fakeNow + 60_000);
    expect(calls).toBe(1);

    // 10 seconds later it is still waiting, not tried three times.
    fakeNow += 10_000;
    await service?.drainNow();
    await service?.waitForIdle();
    expect(calls).toBe(1);

    // Once the reset arrives (still inside the 5-minute dedupe TTL), Attempt 2 runs for real and succeeds.
    fakeNow = Number(rowsAfter1[0]?.available_at) + 100;
    await service?.drainNow();
    await service?.waitForIdle();
    expect(calls).toBe(2);
    expect(readReceipt(SUBAGENT_CHAT_KEY, key)?.outcome).toBe("processed");
  });

  it("clears stale agent-job terminal cache even after dedupe TTL expired (5-to-10-minute cooldown retry)", async () => {
    await seedChat(SUBAGENT_CHAT_KEY, SUBAGENT_SESSION_ID, "worker");

    let calls = 0;
    const resetInMs = 7 * 60_000;
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      calls += 1;
      if (calls === 1) {
        throw makeRateLimitError({ retryAfterMs: resetInMs });
      }
      if (opts.runId) {
        emitAgentEvent({ runId: opts.runId, stream: "lifecycle", data: { phase: "end", endedAt: Date.now() } });
      }
      return { payloads: [{ text: "Resumed after 7m cooldown." }] };
    });

    const key = await enqueueKind("inbox-answer", SUBAGENT_CHAT_KEY, "cooldown-7m");
    service?.start();
    await service?.drainNow();
    await service?.waitForIdle();
    expect(calls).toBe(1);

    const rowsAfter1 = readQueueRows(SUBAGENT_CHAT_KEY);
    expect(rowsAfter1).toHaveLength(1);
    // Simulate dedupe sweeping after 5 minutes while agentRunCache (10 min TTL) still holds Attempt 1's error.
    gatewayContext.dedupe.clear();

    fakeNow = Number(rowsAfter1[0]?.available_at) + 100;
    await service?.drainNow();
    await service?.waitForIdle();
    expect(calls).toBe(2);
    expect(readReceipt(SUBAGENT_CHAT_KEY, key)?.outcome).toBe("processed");
  });

  it("waits out a usage limit without a known reset on outage backoff instead of dropping after 3 tries in 10s", async () => {
    await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");

    let calls = 0;
    state.agentCommand.mockImplementation(async () => {
      calls += 1;
      if (calls <= 3) {
        throw makeRateLimitError();
      }
      return { payloads: [{ text: "Succeeded on attempt 4." }] };
    });

    const key = await enqueueKind("timer", WORKER_CHAT_KEY, "outage-no-reset");
    service?.start();

    // Attempt 1 -> outage backoff (+5s)
    await service?.drainNow();
    await service?.waitForIdle();
    expect(calls).toBe(1);
    const row1 = readQueueRows(WORKER_CHAT_KEY)[0];
    expect(Number(row1?.available_at) - fakeNow).toBeGreaterThanOrEqual(4_000);

    // Attempt 2 -> runs agent for real (NOT dedupe hit!), still rate-limited -> outage backoff (+15s)
    fakeNow = Number(row1?.available_at) + 10;
    await service?.drainNow();
    await service?.waitForIdle();
    expect(calls).toBe(2);
    const row2 = readQueueRows(WORKER_CHAT_KEY)[0];
    expect(Number(row2?.available_at) - fakeNow).toBeGreaterThanOrEqual(14_000);

    // Attempt 3 -> runs agent for real, still rate-limited -> outage backoff (+30s), NOT dropped at 3!
    fakeNow = Number(row2?.available_at) + 10;
    await service?.drainNow();
    await service?.waitForIdle();
    expect(calls).toBe(3);
    const row3 = readQueueRows(WORKER_CHAT_KEY)[0];
    expect(row3).toBeDefined();
    expect(Number(row3?.available_at) - fakeNow).toBeGreaterThanOrEqual(29_000);

    // Attempt 4 -> succeeds!
    fakeNow = Number(row3?.available_at) + 10;
    await service?.drainNow();
    await service?.waitForIdle();
    expect(calls).toBe(4);
    expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("processed");
  });

  it("keeps failed dedupe intact for direct non-queue agent RPC calls and never re-runs a succeeded call", async () => {
    await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");

    let calls = 0;
    state.agentCommand.mockImplementation(async () => {
      calls += 1;
      throw new Error("direct call failed");
    });

    const callDirect = async (idempotencyKey: string) => {
      const responses: Array<{ ok: boolean; payload?: unknown; meta?: Record<string, unknown> }> = [];
      await agentHandlers.agent({
        req: { id: `req-${idempotencyKey}`, type: "req", method: "agent", params: {} },
        params: {
          sessionKey: WORKER_CHAT_KEY,
          message: "hello direct",
          idempotencyKey,
        },
        client: backendClient(),
        isWebchatConnect: () => false,
        respond: (ok, payload, _error, meta) => {
          responses.push({ ok, payload, meta });
        },
        context: gatewayContext,
      });
      return responses;
    };

    const first = await callDirect("direct-idem-1");
    expect(first[0]?.ok).toBe(true);
    await waitForAgentRun("direct-idem-1", 2_000);
    expect(calls).toBe(1);

    // Direct retry without sessionInputDispatch gets cached failed dedupe without re-running agentCommand.
    const second = await callDirect("direct-idem-1");
    expect(second[0]?.ok).toBe(false);
    expect(second[0]?.meta?.cached).toBe(true);
    expect(calls).toBe(1);

    // A succeeded session-input call is also never re-run even with sessionInputDispatch.
    state.agentCommand.mockReset().mockResolvedValue({ payloads: [{ text: "ok" }] });
    const run1 = await runGatewaySubagentFromSessionInput({
      sessionKey: WORKER_CHAT_KEY,
      message: "run once",
      idempotencyKey: "succeeded-idem-1",
    });
    await waitForAgentRun(run1.runId, 2_000);
    expect(state.agentCommand).toHaveBeenCalledTimes(1);

    const run2 = await runGatewaySubagentFromSessionInput({
      sessionKey: WORKER_CHAT_KEY,
      message: "run once",
      idempotencyKey: "succeeded-idem-1",
    });
    expect(run2.runId).toBe("succeeded-idem-1");
    expect(state.agentCommand).toHaveBeenCalledTimes(1);
  });

  it("persists workStarted durably on the queue row so a simulated restart + lease reclaim settles stopped-partway without rerunning", async () => {
    const workerTranscript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");

    let run1Started: (() => void) | undefined;
    const run1Reached = new Promise<void>((resolve) => {
      run1Started = resolve;
    });
    let calls = 0;
    let watchedDuringRun = false;
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      calls += 1;
      watchedDuringRun = isAgentRunWorkWatched(opts.runId);
      // Simulate ACP onPromptSending or CLI supervisor.spawn marking unobservable work started,
      // then hanging as if the gateway crashed mid-turn without settling the row.
      noteAgentRunWorkStarted(opts.runId, "unobservable");
      run1Started?.();
      await new Promise<void>(() => {
        // intentionally never settles (simulated crash)
      });
    });

    const key = await enqueueKind("inbox-answer", WORKER_CHAT_KEY, "restart-durable-work");
    service?.start();
    const drainPromise = service?.drainNow();
    await run1Reached;
    expect(calls).toBe(1);
    expect(watchedDuringRun).toBe(true);

    // Durable mark is already written in SQLite payload_json before the turn finishes.
    const rowMidCrash = getPlayerOneDb()
      .prepare("SELECT delivery_id, payload_json FROM session_input_queue WHERE session_key = ?")
      .get(WORKER_CHAT_KEY) as { delivery_id?: string; payload_json?: string } | undefined;
    expect(rowMidCrash?.delivery_id).toBeTruthy();
    const parsedPayload = JSON.parse(rowMidCrash?.payload_json ?? "{}") as { workStarted?: string };
    expect(parsedPayload.workStarted).toBe("unobservable");

    // Simulate process crash + fresh gateway process with brand-new service & expired lease.
    service?.stop();
    await drainPromise?.catch(() => undefined);
    expect(isAgentRunWorkWatched(rowMidCrash?.delivery_id)).toBe(false);

    // Expire the lease in SQLite so the restarted service reclaims the row.
    fakeNow += 60_000;
    getPlayerOneDb()
      .prepare("UPDATE session_input_queue SET lease_expires_at = ? WHERE session_key = ?")
      .run(fakeNow - 1_000, WORKER_CHAT_KEY);

    const restartedService = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(getPlayerOneDb()),
      now: () => fakeNow,
      processStartedAt: fakeNow,
      maxAttempts: 3,
      retryDelayMs: () => 1_000,
      pollIntervalMs: 60_000,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      subagent: {
        waitForRun: async ({ runId, timeoutMs }) => await waitForAgentRun(runId, timeoutMs ?? 5_000),
      },
      runFromStoredAuthority: runGatewaySubagentFromSessionInput,
    });
    service = restartedService;
    restartedService.start();
    await restartedService.drainNow();
    await restartedService.waitForIdle();

    // Never ran a second time; settled once as stopped-partway with Inbox answer heading data.
    expect(calls).toBe(1);
    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);
    expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("dropped");
    const notices = readFailureNotices(workerTranscript);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.playerOneSystem?.data).toMatchObject({
      stoppedPartway: "unobservable",
      inboxKind: "answer",
      cardOnly: true,
    });
  });

  it("propagates post-compaction-check child-run tool calls and audioAsVoice / suppressed-display output as work started", async () => {
    const workerTranscript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");

    // 1. Tool event under `${runId}:post-compaction-check:0` blocks retry.
    let calls1 = 0;
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      calls1 += 1;
      if (opts.runId) {
        emitAgentEvent({
          runId: `${opts.runId}:post-compaction-check:0`,
          stream: "tool",
          data: { phase: "start", name: "exec" },
        });
      }
      throw new Error("failed after post-compaction tool");
    });

    const key1 = await enqueueKind("timer", WORKER_CHAT_KEY, "c2-post-compaction-tool");
    await stepDrain();
    expect(calls1).toBe(1);
    expect(readReceipt(WORKER_CHAT_KEY, key1)?.outcome).toBe("dropped");

    // 2. audioAsVoice-only assistant event blocks retry.
    let calls2 = 0;
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      calls2 += 1;
      if (opts.runId) {
        emitAgentEvent({
          runId: opts.runId,
          stream: "assistant",
          data: { audioAsVoice: true },
        });
      }
      throw new Error("failed after voice output");
    });

    const key2 = await enqueueKind("timer", WORKER_CHAT_KEY, "c2-audio-as-voice");
    await stepDrain();
    expect(calls2).toBe(1);
    expect(readReceipt(WORKER_CHAT_KEY, key2)?.outcome).toBe("dropped");

    // 3. Direct noteAgentRunWorkStarted("answer") (as emitted under suppressAssistantDisplay) blocks retry.
    let calls3 = 0;
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      calls3 += 1;
      noteAgentRunWorkStarted(opts.runId, "answer");
      throw new Error("failed after suppressed-display text");
    });

    const key3 = await enqueueKind("timer", WORKER_CHAT_KEY, "c2-suppressed-answer");
    await stepDrain();
    expect(calls3).toBe(1);
    expect(readReceipt(WORKER_CHAT_KEY, key3)?.outcome).toBe("dropped");
    expect(readFailureNotices(workerTranscript)).toHaveLength(3);
  });

  it("retries when runEmbeddedPiAgent resolves normally on timeout or terminal error instead of deduping to ok", async () => {
    await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");

    let calls = 0;
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      calls += 1;
      if (calls === 1) {
        // Simulate emitResolvedRunTimeoutEnd: lifecycle:end with aborted + stopReason: "timeout",
        // followed by normal promise resolution.
        if (opts.runId) {
          emitAgentEvent({
            runId: opts.runId,
            stream: "lifecycle",
            data: { phase: "end", aborted: true, stopReason: "timeout", endedAt: Date.now() },
          });
        }
        return { payloads: [], meta: { aborted: true, stopReason: "timeout" } };
      }
      return { payloads: [{ text: "Succeeded on attempt 2 after timeout." }] };
    });

    const key = await enqueueKind("timer", WORKER_CHAT_KEY, "h2-resolved-timeout");
    await stepDrain();

    expect(calls).toBe(2);
    expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("processed");
  });

  it("blocks duplicate interrupt delivery from concurrently steering an in-flight processOne row", async () => {
    await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");

    let releaseFirst: (() => void) | undefined;
    let firstRunning: (() => void) | undefined;
    const firstEntered = new Promise<void>((resolve) => {
      firstRunning = resolve;
    });
    let calls = 0;
    state.agentCommand.mockImplementation(async () => {
      calls += 1;
      firstRunning?.();
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      return { payloads: [{ text: "Done once." }] };
    });

    if (!service) {
      throw new Error("service not initialized");
    }
    await service.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: "c3-dup-interrupt",
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: "timer-callback",
        text: "Timer fired.",
      },
    });

    service.start();
    const drainPromise = service.drainNow();
    await firstEntered;

    // Expire lease in SQLite and re-deliver the same interrupt key while processOne is still active.
    fakeNow += 60_000;
    getPlayerOneDb()
      .prepare("UPDATE session_input_queue SET lease_expires_at = ? WHERE session_key = ?")
      .run(fakeNow - 1_000, WORKER_CHAT_KEY);
    await service.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: "c3-dup-interrupt",
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: "timer-callback",
        text: "Timer fired.",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(calls).toBe(1);

    releaseFirst?.();
    await drainPromise;
    await service.waitForIdle();
    expect(calls).toBe(1);
    expect(readReceipt(WORKER_CHAT_KEY, "c3-dup-interrupt")?.outcome).toBe("processed");
  });

  it("does not misclassify non-timeout aborts as timeout and keeps direct caller resolved dedupe unchanged", async () => {
    await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");

    // 1. Non-timeout abort (stopReason: "aborted", aborted: true) must NOT write ok: false or retry.
    let abortCalls = 0;
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      abortCalls += 1;
      if (opts.runId) {
        emitAgentEvent({
          runId: opts.runId,
          stream: "lifecycle",
          data: { phase: "end", aborted: true, stopReason: "aborted", endedAt: Date.now() },
        });
      }
      return { payloads: [], meta: { aborted: true, stopReason: "aborted" } };
    });

    const runAborted = await runGatewaySubagentFromSessionInput({
      sessionKey: WORKER_CHAT_KEY,
      message: "aborted turn",
      idempotencyKey: "non-timeout-abort-1",
    });
    await waitForAgentRun(runAborted.runId, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const abortDedupe = gatewayContext.dedupe.get("agent:non-timeout-abort-1");
    expect(abortDedupe?.ok).toBe(true);
    expect((abortDedupe?.payload as { status?: string } | undefined)?.status).toBe("ok");
    // Re-dispatch does not re-run a non-timeout abort.
    await runGatewaySubagentFromSessionInput({
      sessionKey: WORKER_CHAT_KEY,
      message: "aborted turn",
      idempotencyKey: "non-timeout-abort-1",
    });
    expect(abortCalls).toBe(1);

    // 2. Direct non-queue agent RPC call resolving on timeout keeps ok: true on both first and replayed response.
    state.agentCommand.mockReset().mockImplementation(async (opts: MockAgentCommandOpts) => {
      if (opts.runId) {
        emitAgentEvent({
          runId: opts.runId,
          stream: "lifecycle",
          data: { phase: "end", aborted: true, stopReason: "timeout", endedAt: Date.now() },
        });
      }
      return { payloads: [], meta: { aborted: true, stopReason: "timeout" } };
    });
    const firstResponses: Array<{ ok: boolean; payload?: unknown; error?: unknown }> = [];
    await agentHandlers.agent({
      req: { id: "req-direct-timeout-1", type: "req", method: "agent", params: {} },
      params: { sessionKey: WORKER_CHAT_KEY, message: "direct timeout", idempotencyKey: "direct-timeout-1" },
      client: backendClient(),
      isWebchatConnect: () => false,
      respond: (ok, payload, error) => {
        firstResponses.push({ ok, payload, error });
      },
      context: gatewayContext,
    });
    await waitForAgentRun("direct-timeout-1", 2_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const replayResponses: Array<{ ok: boolean; payload?: unknown; error?: unknown }> = [];
    await agentHandlers.agent({
      req: { id: "req-direct-timeout-2", type: "req", method: "agent", params: {} },
      params: { sessionKey: WORKER_CHAT_KEY, message: "direct timeout", idempotencyKey: "direct-timeout-1" },
      client: backendClient(),
      isWebchatConnect: () => false,
      respond: (ok, payload, error) => {
        replayResponses.push({ ok, payload, error });
      },
      context: gatewayContext,
    });
    expect(replayResponses[0]?.ok).toBe(true);
    expect((replayResponses[0]?.payload as { status?: string } | undefined)?.status).toBe("ok");

    // 3. Resolved terminal error on sessionInputDispatch records ok: false with error and awaits post-lifecycle settle.
    let errCalls = 0;
    state.agentCommand.mockReset().mockImplementation(async (opts: MockAgentCommandOpts) => {
      errCalls += 1;
      if (errCalls === 1) {
        if (opts.runId) {
          emitAgentEvent({
            runId: opts.runId,
            stream: "lifecycle",
            data: {
              phase: "error",
              error: "Rate limit reached",
              modelFailure: { reason: "rate_limit" },
              endedAt: Date.now(),
            },
          });
        }
        // Simulate post-lifecycle cleanup work before .then() runs.
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { payloads: [], meta: { error: { kind: "rate_limit", message: "Rate limit reached" } } };
      }
      return { payloads: [{ text: "Recovered on attempt 2." }] };
    });

    const errKey = await enqueueKind("timer", WORKER_CHAT_KEY, "h2-resolved-error-settle");
    await stepDrain();
    expect(errCalls).toBe(2);
    expect(readReceipt(WORKER_CHAT_KEY, errKey)?.outcome).toBe("processed");
  });
});

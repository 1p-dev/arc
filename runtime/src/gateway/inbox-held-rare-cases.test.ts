/**
 * Tests for the remaining rare cases in held Inbox replies:
 *
 * 1. Settling an Inbox entry with a held reply while a session lane is held
 *    between two model attempts (`holdLaneForTurn`, `getQueueSize === 0`,
 *    `isLaneHeld === true`, called from outside `holdScope` as a CLI fallback
 *    MCP call arrives) never waits for `LANE_HOLD_IDLE_MS`.
 * 2. When transcript read-back cannot cover a held reply (file grew past the
 *    read-back cap or is unreadable), its words are preserved with an uncertain
 *    notice instead of silently dropped, and it is never sent twice.
 * 3. Leftover held replies on already-settled entries are settled once by the
 *    background boot job (`settleHeldInboxRepliesOnBoot`), without holding up
 *    gateway start or letting one hanging chat block other chats.
 * 4. `evt=session-input-replay-skipped` is logged once per settlement when the
 *    transcript read-back cannot cover a held reply, and never when delivery is
 *    confirmed in the transcript.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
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
import type { InboxHeldReply } from "../channels/operator/inbox-conversation-contract.js";
import { answerOwnQuestionHere } from "../channels/operator/own-questions.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  closeOperatorRequest,
  getOperatorRequest,
  notifyOperator,
  reconcileHeldInboxRepliesOnBoot,
  settleHeldInboxRepliesOnBoot,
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
import {
  clearCommandLane,
  enqueueCommandInLane,
  getQueueSize,
  isLaneHeld,
  resetAllLanes,
} from "../process/command-queue.js";
import { holdLaneForTurn } from "../process/lane-hold.js";
import { createBootJobs } from "./boot-jobs.js";
import { createInboxReplyBridge } from "./inbox-reply-bridge.js";
import { applyOperatorSessionPatch } from "./operator-session-patch.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { createChatRunState } from "./server-chat.js";
import { agentHandlers } from "./server-methods/agent.js";
import { operatorHandlers } from "./server-methods/operator.js";
import { sessionsHandlers } from "./server-methods/sessions.js";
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

const outsideTheTurn = AsyncLocalStorage.snapshot();

const CHAT_A_KEY = "agent:worker:chat:75555555-5555-4555-8555-555555555555";
const CHAT_A_SESSION_ID = "sid-worker-inbox-rare-a";
const CHAT_B_KEY = "agent:worker:chat:76666666-6666-4666-8666-666666666666";
const CHAT_B_SESSION_ID = "sid-worker-inbox-rare-b";
const CATALOG = [
  { id: "gpt-5.4", name: "GPT-5.4", provider: "openai", contextWindow: 128_000 },
  { id: "gpt-small", name: "GPT Small", provider: "openai", contextWindow: 128_000 },
];
const UNCERTAIN_HOLD_REASON =
  "Arc couldn't check whether this reached the chat, so it wasn't sent again. If it isn't there, send it in the chat.";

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

function appendTranscriptFiller(filePath: string): void {
  const fillerLines = Array.from({ length: 6 }, (_, index) =>
    JSON.stringify({
      type: "message",
      id: `filler-${fakeNow}-${index}`,
      parentId: index === 0 ? null : `filler-${fakeNow}-${index - 1}`,
      timestamp: new Date(fakeNow + 10_000 + index * 1_000).toISOString(),
      message: { role: "toolResult", content: "x".repeat(40_000), timestamp: fakeNow + 10_000 + index * 1_000 },
    }),
  );
  fs.appendFileSync(filePath, `${fillerLines.join("\n")}\n`, "utf8");
}

function buildServiceAndBridge(opts?: {
  transcriptReadBackMaxBytes?: number;
  wrapListHeldReplies?: (
    real: (requestIds?: readonly string[]) => ReadonlyMap<string, InboxHeldReply[]>,
  ) => (requestIds?: readonly string[]) => ReadonlyMap<string, InboxHeldReply[]>;
  wrapSettleHeldReplies?: (
    real: (params: { requestId: string; includeAnswers?: boolean }) => Promise<number>,
  ) => (params: { requestId: string; includeAnswers?: boolean }) => Promise<number>;
}): ReturnType<typeof createGatewaySessionInputDeliveryService> {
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
    ...(opts?.transcriptReadBackMaxBytes !== undefined
      ? { transcriptReadBackMaxBytes: opts.transcriptReadBackMaxBytes }
      : {}),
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
    listHeldReplies:
      opts?.wrapListHeldReplies && inboxBridge.listHeldReplies
        ? opts.wrapListHeldReplies(inboxBridge.listHeldReplies)
        : inboxBridge.listHeldReplies,
    retryHeldReply: inboxBridge.retryHeldReply,
    discardHeldReply: inboxBridge.discardHeldReply,
    settleHeldRepliesForEntry:
      opts?.wrapSettleHeldReplies && inboxBridge.settleHeldRepliesForEntry
        ? opts.wrapSettleHeldReplies(inboxBridge.settleHeldRepliesForEntry)
        : inboxBridge.settleHeldRepliesForEntry,
    chatTitle: () => "Worker chat",
    warn: vi.fn(),
  });
  return svc;
}

async function stepDrainUntilSettledOrHeld(sessionKey: string, maxRounds = 30) {
  service?.start();
  for (let round = 0; round < maxRounds; round += 1) {
    await service?.drainNow();
    await service?.waitForIdle();
    const active = readQueueRows(sessionKey).filter((row) => !row.delivery_issue);
    if (active.length === 0) {
      return;
    }
    const earliest = Math.min(...active.map((row) => Number(row.available_at ?? fakeNow)));
    fakeNow = earliest > fakeNow ? earliest + 10 : fakeNow + 6_000;
  }
}

async function createHeldReply(
  sessionKey: string,
  question: string,
  replyWords: string,
  idempotencyKey: string,
): Promise<string> {
  const asked = await askOperator({
    question,
    source: { kind: "agent", agentId: "worker", sessionKey },
    options: ["Yes", "No"],
  });
  state.agentCommand.mockRejectedValue(new Error("provider rejected context before start"));
  const res = await callOperatorRpc("operator.replyToRequest", {
    requestId: asked.requestId,
    message: replyWords,
    idempotencyKey,
  });
  expect(res.ok).toBe(true);
  await stepDrainUntilSettledOrHeld(sessionKey);
  expect(
    readQueueRows(sessionKey).some((row) => row.idempotency_key === idempotencyKey && Boolean(row.delivery_issue)),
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
      throw new Error(`timed out after ${ms}ms waiting on held session lane`);
    }
    return result.value;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

beforeEach(() => {
  fakeNow = Date.now();
  state.agentCommand.mockReset();
  env = createA2aTestEnvironment("inbox-held-rare-cases-");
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
  clearCommandLane(resolveSessionLane(CHAT_A_KEY));
  clearCommandLane(resolveSessionLane(CHAT_B_KEY));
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

describe("held Inbox reply rare cases", () => {
  it("does not wait for LANE_HOLD_IDLE_MS when a fallback model settles an entry while the session lane is held between attempts", async () => {
    const transcriptPath = await seedChat(CHAT_A_KEY, CHAT_A_SESSION_ID);
    const requestId = await createHeldReply(
      CHAT_A_KEY,
      "Proceed with the fallback release?",
      "Held words during model fallback.",
      "held-lane-hold-1",
    );
    service!.stop();

    const lane = resolveSessionLane(CHAT_A_KEY);
    await holdLaneForTurn(async () => {
      // First model attempt claims the lane and ends; the hold keeps the lane reserved while getQueueSize is 0.
      await enqueueCommandInLane(lane, async () => {}, { claimsLane: true });
      expect(getQueueSize(lane)).toBe(0);
      expect(isLaneHeld(lane)).toBe(true);

      // Simulate a CLI fallback model calling the questions tool over HTTP (fresh async context outside holdScope).
      const settled = await runWithTimeout(
        outsideTheTurn(() =>
          answerOwnQuestionHere({
            requestId,
            sessionKey: CHAT_A_KEY,
            answer: "Yes",
          }),
        ),
      );
      expect(settled).toMatchObject({ ok: true, answer: "Yes" });
      expect(getOperatorRequest(requestId)?.status).toBe("answered");

      // Notice stays deferred behind the open hold until the fallback turn finishes.
      expect(failureNoticeRows(transcriptPath)).toHaveLength(0);
    });

    // Once holdLaneForTurn releases the hold, the deferred settlement writes the notice and drops the row.
    await enqueueCommandInLane(lane, async () => {});
    expect(readQueueRows(CHAT_A_KEY)).toHaveLength(0);
    expect(readReceipt(CHAT_A_KEY, "held-lane-hold-1")?.outcome).toBe("dropped");
    const notices = failureNoticeRows(transcriptPath);
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(notices[0]?.message?.content)).toContain("Held words during model fallback.");
    expect(notices[0]?.message?.playerOneSystem?.data).toMatchObject({
      inboxKind: "reply",
      cardOnly: true,
    });
  });

  it("shows the reply words with an uncertain notice, logs evt=session-input-replay-skipped once, and does not resend when the transcript grew past the read-back cap", async () => {
    service?.stop();
    service = buildServiceAndBridge({ transcriptReadBackMaxBytes: 128_000 });
    const transcriptPath = await seedChat(CHAT_A_KEY, CHAT_A_SESSION_ID);
    const requestId = await createHeldReply(
      CHAT_A_KEY,
      "Keep these words after heavy chat growth?",
      "Cap hotel spend at 180 per night.",
      "held-uncovered-growth-1",
    );
    const deferredRequestId = await createHeldReply(
      CHAT_A_KEY,
      "Deferred heavy chat growth?",
      "Deferred uncertain reply words.",
      "held-uncovered-growth-deferred-2",
    );
    service.stop();
    const callsBeforeSettle = state.agentCommand.mock.calls.length;

    // Grow the transcript past the 128 KB read-back cap with entries newer than both held rows' createdAt.
    const fillerLines = Array.from({ length: 6 }, (_, index) =>
      JSON.stringify({
        type: "message",
        id: `filler-${index}`,
        parentId: index === 0 ? null : `filler-${index - 1}`,
        timestamp: new Date(fakeNow + 10_000 + index * 1_000).toISOString(),
        message: { role: "toolResult", content: "x".repeat(40_000), timestamp: fakeNow + 10_000 + index * 1_000 },
      }),
    );
    fs.appendFileSync(transcriptPath, `${fillerLines.join("\n")}\n`, "utf8");
    serviceLoggerWarn.mockClear();

    const settled = await answerOwnQuestionHere({
      requestId,
      sessionKey: CHAT_A_KEY,
      answer: "Yes",
    });
    expect(settled).toMatchObject({ ok: true, answer: "Yes" });

    // Also exercise the deferred busy-lane path: both pre-check and shouldWrite run, yet the log fires once.
    const lane = resolveSessionLane(CHAT_A_KEY);
    const turnGate = createDeferred();
    const turnTask = enqueueCommandInLane(lane, async () => {
      await turnGate.promise;
    });
    try {
      const deferredSettled = await runWithTimeout(
        answerOwnQuestionHere({
          requestId: deferredRequestId,
          sessionKey: CHAT_A_KEY,
          answer: "Yes",
        }),
      );
      expect(deferredSettled).toMatchObject({ ok: true, answer: "Yes" });
    } finally {
      turnGate.resolve();
      await turnTask;
    }
    await enqueueCommandInLane(lane, async () => {});

    expect(state.agentCommand.mock.calls.length).toBe(callsBeforeSettle);
    expect(readQueueRows(CHAT_A_KEY)).toHaveLength(0);
    expect(readReceipt(CHAT_A_KEY, "held-uncovered-growth-1")?.outcome).toBe("dropped");
    expect(readReceipt(CHAT_A_KEY, "held-uncovered-growth-deferred-2")?.outcome).toBe("dropped");

    const notices = failureNoticeRows(transcriptPath);
    expect(notices).toHaveLength(2);
    for (const expectedWords of ["Cap hotel spend at 180 per night.", "Deferred uncertain reply words."]) {
      const matched = notices.find((row) => JSON.stringify(row.message?.content).includes(expectedWords));
      expect(matched).toBeDefined();
      expect(JSON.stringify(matched?.message?.content)).toContain(
        "Arc couldn't check whether your reply from the Inbox reached this chat, so it wasn't sent again. If it isn't above, send it here.",
      );
      expect(matched?.message?.playerOneSystem?.data).toMatchObject({
        inboxKind: "reply",
        cardOnly: true,
      });
    }

    const replaySkippedWarnings = serviceLoggerWarn.mock.calls
      .map((call) => call[0])
      .filter((msg) => msg.includes("evt=session-input-replay-skipped"));
    expect(replaySkippedWarnings).toHaveLength(2);
    for (const warning of replaySkippedWarnings) {
      expect(warning).toMatch(
        new RegExp(
          `evt=session-input-replay-skipped deliveryId=\\S+ sessionKey=${CHAT_A_KEY} reason=transcript-not-read-back-to-row queuedAt=\\S+ readBytes=128000`,
          "u",
        ),
      );
    }
  });

  it("keeps a held reply intact when the transcript is unreadable at settlement, and skips the notice when delivery is confirmed in the transcript", async () => {
    const transcriptPath = await seedChat(CHAT_A_KEY, CHAT_A_SESSION_ID);

    // 1. Missing/unreadable transcript must NOT silently drop the held row.
    const missingReqId = await createHeldReply(
      CHAT_A_KEY,
      "Missing transcript entry?",
      "Words must survive missing transcript.",
      "held-missing-transcript-1",
    );
    service!.stop();
    const savedTranscript = fs.readFileSync(transcriptPath, "utf8");
    fs.rmSync(transcriptPath);

    const closed = await closeOperatorRequest({
      requestId: missingReqId,
      outcome: "Closed while transcript missing",
      closedBySessionKey: CHAT_A_KEY,
    });
    expect(closed.ok).toBe(true);
    expect(readQueueRows(CHAT_A_KEY).map((row) => row.idempotency_key)).toEqual(["held-missing-transcript-1"]);
    expect(readReceipt(CHAT_A_KEY, "held-missing-transcript-1")).toBeUndefined();

    // Restore transcript and settle -> notice writes with the words and row drops cleanly.
    fs.writeFileSync(transcriptPath, savedTranscript, "utf8");
    expect(await service!.settleHeldInboxItemsForEntry({ requestId: missingReqId })).toBe(1);
    expect(readQueueRows(CHAT_A_KEY)).toHaveLength(0);
    expect(readReceipt(CHAT_A_KEY, "held-missing-transcript-1")?.outcome).toBe("dropped");
    expect(
      failureNoticeRows(transcriptPath).some((row) =>
        JSON.stringify(row.message?.content).includes("Words must survive missing transcript."),
      ),
    ).toBe(true);

    // 2. Control: a reply genuinely persisted in the transcript is dropped with no extra failure notice.
    const persistedReqId = await createHeldReply(
      CHAT_A_KEY,
      "Already persisted entry?",
      "Already arrived in chat.",
      "held-already-persisted-2",
    );
    service!.stop();
    const noticesBefore = failureNoticeRows(transcriptPath).length;
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "message",
        id: "persisted-user-row",
        parentId: null,
        timestamp: new Date(fakeNow + 1_000).toISOString(),
        message: {
          role: "user",
          content: "Already arrived in chat.",
          clientMessageId: "held-already-persisted-2",
          timestamp: fakeNow + 1_000,
        },
      })}\n`,
      "utf8",
    );
    serviceLoggerWarn.mockClear();
    expect(await service!.settleHeldInboxItemsForEntry({ requestId: persistedReqId })).toBe(1);
    expect(readQueueRows(CHAT_A_KEY)).toHaveLength(0);
    expect(readReceipt(CHAT_A_KEY, "held-already-persisted-2")?.outcome).toBe("dropped");
    expect(failureNoticeRows(transcriptPath)).toHaveLength(noticesBefore);
    expect(serviceLoggerWarn.mock.calls.some((call) => call[0].includes("evt=session-input-replay-skipped"))).toBe(
      false,
    );
  });

  it("settles leftover held replies on already-settled entries once at boot while preserving live, undo, heldUntil, unread notice, and held answer rows", async () => {
    const transcriptPath = await seedChat(CHAT_A_KEY, CHAT_A_SESSION_ID);

    // Seed held replies whose entries are settled directly in orchestration.db (simulating a crash before
    // onInboxRowHeld wrote their notices or a restart that dropped deferred lane notices).
    const answeredId = await createHeldReply(
      CHAT_A_KEY,
      "Crash after answered?",
      "Orphaned reply on answered entry.",
      "boot-orphan-answered-1",
    );
    const dismissedId = await createHeldReply(
      CHAT_A_KEY,
      "Dropped notice after dismissed?",
      "Orphaned reply on dismissed entry.",
      "boot-orphan-dismissed-2",
    );
    const closedId = await createHeldReply(
      CHAT_A_KEY,
      "Crash after closed?",
      "Orphaned reply on closed entry.",
      "boot-orphan-closed-3",
    );
    const readNotice = await notifyOperator({
      message: "Read notice with orphaned held reply.",
      source: { kind: "agent", agentId: "worker", sessionKey: CHAT_A_KEY },
      showInBell: true,
    });
    const showOnceReadId = await createHeldReply(
      CHAT_A_KEY,
      "Show-once notice already read?",
      "Orphaned reply on notice_read entry.",
      "boot-orphan-notice-read-5",
    );
    const alreadyNoticedId = await createHeldReply(
      CHAT_A_KEY,
      "Crash between notice append and row drop?",
      "Notice already on disk before crash.",
      "boot-orphan-post-write-crash-6",
    );

    // Controls that must NOT be settled at boot:
    const pendingId = await createHeldReply(
      CHAT_A_KEY,
      "Still open question?",
      "Keep held on open question.",
      "boot-keep-pending-1",
    );
    const undoId = await createHeldReply(
      CHAT_A_KEY,
      "Undo-window entry?",
      "Keep held during dismiss undo.",
      "boot-keep-undo-2",
    );
    const deferredId = await createHeldReply(
      CHAT_A_KEY,
      "Deferred heldUntil entry?",
      "Keep held under heldUntil.",
      "boot-keep-held-until-3",
    );
    const unreadNotice = await notifyOperator({
      message: "Still-unread notice.",
      source: { kind: "agent", agentId: "worker", sessionKey: CHAT_A_KEY },
      showInBell: true,
    });
    const showOnceUnreadAgainId = await createHeldReply(
      CHAT_A_KEY,
      "Show-once notice marked unread again?",
      "Keep held on notice_read marked unread.",
      "boot-keep-notice-read-unread-5",
    );
    const answerAsk = await askOperator({
      question: "Approve budget at boot?",
      source: { kind: "agent", agentId: "worker", sessionKey: CHAT_A_KEY },
      options: ["Approve", "Reject"],
    });

    state.agentCommand.mockRejectedValue(new Error("provider rejected context before start"));
    await callOperatorRpc("operator.replyToRequest", {
      requestId: readNotice.requestId,
      message: "Orphaned reply on read notice.",
      idempotencyKey: "boot-orphan-read-notice-4",
    });
    await callOperatorRpc("operator.replyToRequest", {
      requestId: unreadNotice.requestId,
      message: "Keep held on unread notice.",
      idempotencyKey: "boot-keep-unread-notice-4",
    });
    await callOperatorRpc("operator.respondToRequest", {
      requestId: answerAsk.requestId,
      answer: "Approve",
    });
    await stepDrainUntilSettledOrHeld(CHAT_A_KEY);
    service!.stop();

    // Put entries into their post-crash DB states without triggering live settlement hooks.
    const db = getOrchestrationDb();
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 30_000).toISOString();
    db.prepare("UPDATE operator_requests SET status = 'answered', noticeUnread = 0 WHERE id = ?").run(answeredId);
    db.prepare(
      "UPDATE operator_requests SET status = 'dismissed', pendingDismissAt = NULL, noticeUnread = 0 WHERE id = ?",
    ).run(dismissedId);
    db.prepare("UPDATE operator_requests SET status = 'closed', noticeUnread = 0 WHERE id = ?").run(closedId);
    db.prepare("UPDATE operator_requests SET noticeUnread = 0, readAt = ? WHERE id = ?").run(
      nowIso,
      readNotice.requestId,
    );
    db.prepare(
      "UPDATE operator_requests SET status = 'cancelled', cancelReason = 'notice_read', noticeUnread = 0 WHERE id = ?",
    ).run(showOnceReadId);
    db.prepare("UPDATE operator_requests SET status = 'closed', noticeUnread = 0 WHERE id = ?").run(alreadyNoticedId);

    // Pre-write alreadyNoticedId's failure notice (simulating crash after transcript append before row drop).
    const alreadyNoticedRow = readQueueRows(CHAT_A_KEY).find(
      (row) => row.idempotency_key === "boot-orphan-post-write-crash-6",
    );
    expect(typeof alreadyNoticedRow?.delivery_id).toBe("string");
    const preWrittenDeliveryId = alreadyNoticedRow!.delivery_id as string;
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "message",
        id: "prewritten-failure-notice",
        parentId: null,
        timestamp: new Date(fakeNow + 1_000).toISOString(),
        message: {
          role: "user",
          content: "Notice already on disk before crash.",
          idempotencyKey: `${preWrittenDeliveryId}:delivery-failed`,
          playerOneSystem: {
            type: "session-input-failed",
            severity: "warn",
            data: { source: "session-input", inboxKind: "reply", cardOnly: true },
          },
          timestamp: fakeNow + 1_000,
        },
      })}\n`,
      "utf8",
    );

    // Controls: undo window, heldUntil, notice_read marked unread again, and held answer whose noticeUnread was lost.
    db.prepare(
      "UPDATE operator_requests SET status = 'dismissed', pendingDismissAt = ?, noticeUnread = 0 WHERE id = ?",
    ).run(futureIso, undoId);
    db.prepare("UPDATE operator_requests SET heldUntil = ? WHERE id = ?").run(futureIso, deferredId);
    db.prepare(
      "UPDATE operator_requests SET status = 'cancelled', cancelReason = 'notice_read', noticeUnread = 1 WHERE id = ?",
    ).run(showOnceUnreadAgainId);
    db.prepare("UPDATE operator_requests SET noticeUnread = 0 WHERE id = ?").run(answerAsk.requestId);

    expect(failureNoticeRows(transcriptPath)).toHaveLength(1);

    // Boot order: sync answer restore first, then background held-reply settlement.
    expect(reconcileHeldInboxRepliesOnBoot().restoredUnread).toBe(1);
    expect(getOperatorRequest(answerAsk.requestId)?.unread).toBe(true);

    await settleHeldInboxRepliesOnBoot();
    await enqueueCommandInLane(resolveSessionLane(CHAT_A_KEY), async () => {});
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const settledCases = [
      { key: "boot-orphan-answered-1", words: "Orphaned reply on answered entry." },
      { key: "boot-orphan-dismissed-2", words: "Orphaned reply on dismissed entry." },
      { key: "boot-orphan-closed-3", words: "Orphaned reply on closed entry." },
      { key: "boot-orphan-read-notice-4", words: "Orphaned reply on read notice." },
      { key: "boot-orphan-notice-read-5", words: "Orphaned reply on notice_read entry." },
      { key: "boot-orphan-post-write-crash-6", words: "Notice already on disk before crash." },
    ];
    const notices = failureNoticeRows(transcriptPath);
    expect(notices).toHaveLength(settledCases.length);
    for (const item of settledCases) {
      expect(readReceipt(CHAT_A_KEY, item.key)?.outcome).toBe("dropped");
      expect(notices.some((row) => JSON.stringify(row.message?.content).includes(item.words))).toBe(true);
    }

    // All 6 control rows (5 replies + 1 held answer) stay held in session_input_queue.
    const remainingKeys = readQueueRows(CHAT_A_KEY).map((row) => row.idempotency_key);
    expect(remainingKeys).toHaveLength(6);
    expect(remainingKeys).toEqual(
      expect.arrayContaining([
        "boot-keep-pending-1",
        "boot-keep-undo-2",
        "boot-keep-held-until-3",
        "boot-keep-unread-notice-4",
        "boot-keep-notice-read-unread-5",
      ]),
    );
    expect(getOperatorRequest(pendingId)?.status).toBe("pending");

    // Re-running at next start writes no duplicate notices ("once").
    expect(await settleHeldInboxRepliesOnBoot()).toBe(0);
    await enqueueCommandInLane(resolveSessionLane(CHAT_A_KEY), async () => {});
    expect(failureNoticeRows(transcriptPath)).toHaveLength(settledCases.length);
  });

  it("finishes boot start before reading anything and delivers notices to other chats even when one chat's settlement hangs", async () => {
    const transcriptA = await seedChat(CHAT_A_KEY, CHAT_A_SESSION_ID);
    const transcriptB = await seedChat(CHAT_B_KEY, CHAT_B_SESSION_ID);

    const askA = await createHeldReply(CHAT_A_KEY, "Hanging chat entry?", "Words for hanging chat A.", "boot-hang-a-1");
    const askB = await createHeldReply(CHAT_B_KEY, "Healthy chat entry?", "Words for healthy chat B.", "boot-ok-b-1");
    service!.stop();

    const db = getOrchestrationDb();
    db.prepare("UPDATE operator_requests SET status = 'answered', noticeUnread = 0 WHERE id = ?").run(askA);
    db.prepare("UPDATE operator_requests SET status = 'answered', noticeUnread = 0 WHERE id = ?").run(askB);

    const hangGate = createDeferred();
    const chatAStarted = createDeferred();
    let listHeldCalls = 0;
    const settleStartedIds: string[] = [];
    service = buildServiceAndBridge({
      wrapListHeldReplies: (real) => (requestIds) => {
        listHeldCalls += 1;
        return real(requestIds);
      },
      wrapSettleHeldReplies: (real) => async (params) => {
        settleStartedIds.push(params.requestId);
        if (params.requestId === askA) {
          chatAStarted.resolve();
          await hangGate.promise;
        }
        return await real(params);
      },
    });

    const bootJobs = createBootJobs();
    try {
      // Starting the boot job returns synchronously BEFORE any DB/queue read or settlement starts.
      bootJobs.start("inbox:settle-held-replies", (signal) => settleHeldInboxRepliesOnBoot(signal));
      expect(listHeldCalls).toBe(0);
      expect(settleStartedIds).toEqual([]);

      await runWithTimeout(chatAStarted.promise);

      // While Chat A is still hanging, Chat B already gets its notice and drops its row.
      await vi.waitFor(
        () => {
          expect(failureNoticeRows(transcriptB)).toHaveLength(1);
          expect(readQueueRows(CHAT_B_KEY)).toHaveLength(0);
        },
        { timeout: 2_000 },
      );
      expect(JSON.stringify(failureNoticeRows(transcriptB)[0]?.message?.content)).toContain(
        "Words for healthy chat B.",
      );
      expect(readReceipt(CHAT_B_KEY, "boot-ok-b-1")?.outcome).toBe("dropped");

      // Chat A is still hung with its row intact.
      expect(failureNoticeRows(transcriptA)).toHaveLength(0);
      expect(readQueueRows(CHAT_A_KEY).map((row) => row.idempotency_key)).toEqual(["boot-hang-a-1"]);
    } finally {
      hangGate.resolve();
      const stopped = await bootJobs.stop({ timeoutMs: 2_000 });
      expect(stopped.timedOut).toBe(false);
    }

    // Once released, Chat A finishes cleanly too.
    expect(failureNoticeRows(transcriptA)).toHaveLength(1);
    expect(JSON.stringify(failureNoticeRows(transcriptA)[0]?.message?.content)).toContain("Words for hanging chat A.");
    expect(readReceipt(CHAT_A_KEY, "boot-hang-a-1")?.outcome).toBe("dropped");
    expect(readQueueRows(CHAT_A_KEY)).toHaveLength(0);
  });

  it("stops boot settlement before reading anything or before starting remaining entries when bootJobs stops", async () => {
    const transcriptA = await seedChat(CHAT_A_KEY, CHAT_A_SESSION_ID);
    const transcriptB = await seedChat(CHAT_B_KEY, CHAT_B_SESSION_ID);

    const askA = await createHeldReply(CHAT_A_KEY, "Stop entry A?", "Words for stop A.", "boot-stop-a-1");
    const askB = await createHeldReply(CHAT_B_KEY, "Stop entry B?", "Words for stop B.", "boot-stop-b-1");
    service!.stop();

    const db = getOrchestrationDb();
    db.prepare("UPDATE operator_requests SET status = 'answered', noticeUnread = 0 WHERE id = ?").run(askA);
    db.prepare("UPDATE operator_requests SET status = 'answered', noticeUnread = 0 WHERE id = ?").run(askB);

    // 1. Immediate stop before the first timer turn reads nothing at all.
    let listHeldCalls = 0;
    service = buildServiceAndBridge({
      wrapListHeldReplies: (real) => (requestIds) => {
        listHeldCalls += 1;
        return real(requestIds);
      },
    });
    const earlyBootJobs = createBootJobs();
    earlyBootJobs.start("inbox:settle-held-replies", (signal) => settleHeldInboxRepliesOnBoot(signal));
    const earlyStop = await earlyBootJobs.stop({ timeoutMs: 2_000 });
    expect(earlyStop.timedOut).toBe(false);
    expect(listHeldCalls).toBe(0);
    expect(readQueueRows(CHAT_A_KEY)).toHaveLength(1);
    expect(readQueueRows(CHAT_B_KEY)).toHaveLength(1);

    // 2. Stopping as the first entry starts prevents the second entry from ever starting.
    const startedIds: string[] = [];
    const midBootJobs = createBootJobs();
    let stopPromise: ReturnType<typeof midBootJobs.stop> | undefined;
    service = buildServiceAndBridge({
      wrapSettleHeldReplies: (real) => (params) => {
        startedIds.push(params.requestId);
        if (startedIds.length === 1) {
          stopPromise = midBootJobs.stop({ timeoutMs: 2_000 });
        }
        return real(params);
      },
    });
    midBootJobs.start("inbox:settle-held-replies", (signal) => settleHeldInboxRepliesOnBoot(signal));
    await vi.waitFor(() => expect(stopPromise).toBeDefined(), { timeout: 2_000 });
    const midStop = await stopPromise!;
    expect(midStop.timedOut).toBe(false);
    expect(startedIds).toHaveLength(1);

    const firstWasA = startedIds[0] === askA;
    expect(failureNoticeRows(firstWasA ? transcriptA : transcriptB)).toHaveLength(1);
    expect(readQueueRows(firstWasA ? CHAT_A_KEY : CHAT_B_KEY)).toHaveLength(0);
    expect(failureNoticeRows(firstWasA ? transcriptB : transcriptA)).toHaveLength(0);
    expect(readQueueRows(firstWasA ? CHAT_B_KEY : CHAT_A_KEY)).toHaveLength(1);
  });

  it("holds instead of dropping on Try again when the transcript is unreadable or grew past the cap, without resending or looping", async () => {
    service?.stop();
    service = buildServiceAndBridge({ transcriptReadBackMaxBytes: 128_000 });
    const transcriptA = await seedChat(CHAT_A_KEY, CHAT_A_SESSION_ID);
    const transcriptB = await seedChat(CHAT_B_KEY, CHAT_B_SESSION_ID);

    // 1. Unreadable/missing transcript on Try again: stays held with approved reason, never resends, second Try again does not loop.
    const missingReqId = await createHeldReply(
      CHAT_A_KEY,
      "Retry with missing transcript?",
      "Words kept across missing transcript retry.",
      "retry-missing-transcript-1",
    );
    service.stop();
    fs.rmSync(transcriptA);
    state.agentCommand.mockReset();
    serviceLoggerWarn.mockClear();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const retryRes = await callOperatorRpc("operator.retryHeldReply", {
        requestId: missingReqId,
        idempotencyKey: "retry-missing-transcript-1",
      });
      expect(retryRes.ok).toBe(true);
      await stepDrainUntilSettledOrHeld(CHAT_A_KEY);

      expect(state.agentCommand).not.toHaveBeenCalled();
      expect(readReceipt(CHAT_A_KEY, "retry-missing-transcript-1")).toBeUndefined();
      expect(readQueueRows(CHAT_A_KEY)).toMatchObject([
        { idempotency_key: "retry-missing-transcript-1", delivery_issue: UNCERTAIN_HOLD_REASON },
      ]);
      const thread = await callOperatorRpc("operator.inboxThreadAll", { id: missingReqId });
      expect(thread.payload.heldReplies).toEqual([
        expect.objectContaining({
          state: "held",
          words: "Words kept across missing transcript retry.",
          deliveryIssue: UNCERTAIN_HOLD_REASON,
        }),
      ]);
      expect((thread.payload.heldReplies as Array<Record<string, unknown>>)[0]).not.toHaveProperty("attachmentAtFault");
    }
    expect(serviceLoggerWarn.mock.calls.some((call) => call[0].includes("evt=session-input-replay-skipped"))).toBe(
      true,
    );

    // 2. Transcript grown past cap on Try again: stays held with approved reason, writes no chat notice yet, second Try again matches.
    const grownReqId = await createHeldReply(
      CHAT_B_KEY,
      "Retry with grown transcript?",
      "Words kept across grown transcript retry.",
      "retry-grown-transcript-1",
    );
    service.stop();
    appendTranscriptFiller(transcriptB);
    state.agentCommand.mockReset();
    serviceLoggerWarn.mockClear();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const retryRes = await callOperatorRpc("operator.retryHeldReply", {
        requestId: grownReqId,
        idempotencyKey: "retry-grown-transcript-1",
      });
      expect(retryRes.ok).toBe(true);
      await stepDrainUntilSettledOrHeld(CHAT_B_KEY);

      expect(state.agentCommand).not.toHaveBeenCalled();
      expect(failureNoticeRows(transcriptB)).toHaveLength(0);
      expect(readReceipt(CHAT_B_KEY, "retry-grown-transcript-1")).toBeUndefined();
      expect(readQueueRows(CHAT_B_KEY)).toMatchObject([
        { idempotency_key: "retry-grown-transcript-1", delivery_issue: UNCERTAIN_HOLD_REASON },
      ]);
      const thread = await callOperatorRpc("operator.inboxThreadAll", { id: grownReqId });
      expect(thread.payload.heldReplies).toEqual([
        expect.objectContaining({
          state: "held",
          words: "Words kept across grown transcript retry.",
          deliveryIssue: UNCERTAIN_HOLD_REASON,
        }),
      ]);
    }
    expect(serviceLoggerWarn.mock.calls.some((call) => call[0].includes("evt=session-input-replay-skipped"))).toBe(
      true,
    );

    // Closing the entry afterwards settles the held reply with the uncertain chat notice.
    const closed = await closeOperatorRequest({
      requestId: grownReqId,
      outcome: "Closed after uncertain hold",
      closedBySessionKey: CHAT_B_KEY,
    });
    expect(closed.ok).toBe(true);
    expect(readQueueRows(CHAT_B_KEY)).toHaveLength(0);
    expect(failureNoticeRows(transcriptB)).toHaveLength(1);
    expect(JSON.stringify(failureNoticeRows(transcriptB)[0]?.message?.content)).toContain(
      "Words kept across grown transcript retry.",
    );

    // 3. Control: really found in chat on Try again finishes processed with no notice and no hold.
    fakeNow += 120_000;
    const persistedReqId = await createHeldReply(
      CHAT_B_KEY,
      "Found in chat on retry?",
      "Already delivered words.",
      "retry-persisted-control-1",
    );
    service.stop();
    const noticesBefore = failureNoticeRows(transcriptB).length;
    fs.appendFileSync(
      transcriptB,
      `${JSON.stringify({
        type: "message",
        id: "persisted-retry-row",
        parentId: null,
        timestamp: new Date(fakeNow + 1_000).toISOString(),
        message: {
          role: "user",
          content: "Already delivered words.",
          clientMessageId: "retry-persisted-control-1",
          timestamp: fakeNow + 1_000,
        },
      })}\n`,
      "utf8",
    );
    state.agentCommand.mockReset();
    const retryPersisted = await callOperatorRpc("operator.retryHeldReply", {
      requestId: persistedReqId,
      idempotencyKey: "retry-persisted-control-1",
    });
    expect(retryPersisted.ok).toBe(true);
    await stepDrainUntilSettledOrHeld(CHAT_B_KEY);
    expect(state.agentCommand).not.toHaveBeenCalled();
    expect(readQueueRows(CHAT_B_KEY)).toHaveLength(0);
    expect(readReceipt(CHAT_B_KEY, "retry-persisted-control-1")?.outcome).toBe("processed");
    expect(failureNoticeRows(transcriptB)).toHaveLength(noticesBefore);

    // 4. Control: ordinary non-Inbox message grown past cap keeps its existing processed-skip behavior.
    fakeNow += 120_000;
    state.agentCommand.mockReset();
    state.agentCommand.mockRejectedValueOnce(new Error("transient failure"));
    await service.deliver({
      sessionKey: CHAT_B_KEY,
      idempotencyKey: "ordinary-grown-control-1",
      steerMode: "defer",
      input: { kind: "user", text: "Ordinary non-inbox message." },
    });
    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();
    expect(readQueueRows(CHAT_B_KEY)).toMatchObject([{ idempotency_key: "ordinary-grown-control-1", attempts: 1 }]);
    appendTranscriptFiller(transcriptB);
    state.agentCommand.mockReset();
    fakeNow += 100;
    await stepDrainUntilSettledOrHeld(CHAT_B_KEY);
    expect(state.agentCommand).not.toHaveBeenCalled();
    expect(readQueueRows(CHAT_B_KEY)).toHaveLength(0);
    expect(readReceipt(CHAT_B_KEY, "ordinary-grown-control-1")?.outcome).toBe("processed");
  });

  it("holds instead of dropping on final failure when the transcript becomes unreadable or grows past the cap", async () => {
    service?.stop();
    service = buildServiceAndBridge({ transcriptReadBackMaxBytes: 128_000 });
    const transcriptA = await seedChat(CHAT_A_KEY, CHAT_A_SESSION_ID);
    const transcriptB = await seedChat(CHAT_B_KEY, CHAT_B_SESSION_ID);

    // 1. Final failure with unreadable/missing transcript.
    const askMissing = await askOperator({
      question: "Final fail with deleted transcript?",
      source: { kind: "agent", agentId: "worker", sessionKey: CHAT_A_KEY },
      options: ["Yes", "No"],
    });
    let missingAttempts = 0;
    state.agentCommand.mockImplementation(async () => {
      missingAttempts += 1;
      if (missingAttempts === 3) {
        // Replace the transcript with a directory so it stays unreadable even when pre-lifecycle failure persistence
        // tries to ensure a header for a missing file.
        fs.rmSync(transcriptA);
        fs.mkdirSync(transcriptA);
      }
      throw new Error("provider failed before start");
    });
    const sendMissing = await callOperatorRpc("operator.replyToRequest", {
      requestId: askMissing.requestId,
      message: "Final failure words missing transcript.",
      idempotencyKey: "final-fail-missing-1",
    });
    expect(sendMissing.ok).toBe(true);
    await stepDrainUntilSettledOrHeld(CHAT_A_KEY);

    expect(missingAttempts).toBe(3);
    expect(readReceipt(CHAT_A_KEY, "final-fail-missing-1")).toBeUndefined();
    expect(readQueueRows(CHAT_A_KEY)).toMatchObject([
      { idempotency_key: "final-fail-missing-1", delivery_issue: UNCERTAIN_HOLD_REASON },
    ]);
    const missingThread = await callOperatorRpc("operator.inboxThreadAll", { id: askMissing.requestId });
    expect(missingThread.payload.heldReplies).toEqual([
      expect.objectContaining({
        state: "held",
        words: "Final failure words missing transcript.",
        deliveryIssue: UNCERTAIN_HOLD_REASON,
      }),
    ]);

    // 2. Final failure with transcript grown past the read-back cap.
    const askGrown = await askOperator({
      question: "Final fail with grown transcript?",
      source: { kind: "agent", agentId: "worker", sessionKey: CHAT_B_KEY },
      options: ["Yes", "No"],
    });
    let grownAttempts = 0;
    state.agentCommand.mockReset();
    state.agentCommand.mockImplementation(async () => {
      grownAttempts += 1;
      if (grownAttempts === 3) {
        appendTranscriptFiller(transcriptB);
      }
      throw new Error("provider failed before start");
    });
    const sendGrown = await callOperatorRpc("operator.replyToRequest", {
      requestId: askGrown.requestId,
      message: "Final failure words grown transcript.",
      idempotencyKey: "final-fail-grown-1",
    });
    expect(sendGrown.ok).toBe(true);
    await stepDrainUntilSettledOrHeld(CHAT_B_KEY);

    expect(grownAttempts).toBe(3);
    expect(failureNoticeRows(transcriptB)).toHaveLength(0);
    expect(readReceipt(CHAT_B_KEY, "final-fail-grown-1")).toBeUndefined();
    expect(readQueueRows(CHAT_B_KEY)).toMatchObject([
      { idempotency_key: "final-fail-grown-1", delivery_issue: UNCERTAIN_HOLD_REASON },
    ]);
    const grownThread = await callOperatorRpc("operator.inboxThreadAll", { id: askGrown.requestId });
    expect(grownThread.payload.heldReplies).toEqual([
      expect.objectContaining({
        state: "held",
        words: "Final failure words grown transcript.",
        deliveryIssue: UNCERTAIN_HOLD_REASON,
      }),
    ]);
  });

  it("does not wait for LANE_HOLD_IDLE_MS when sessions.patch or applyOperatorSessionPatch records a refused model while the session lane is held", async () => {
    const seedOversizedChat = async (sessionKey: string, sessionId: string): Promise<string> => {
      const transcriptPath = await seedChat(sessionKey, sessionId);
      const loaded = loadSessionEntry(sessionKey);
      await SessionStore.upsert(loaded.storePath, loaded.canonicalKey, {
        sessionId,
        updatedAt: fakeNow,
        playerOneSessionVersion: 1,
        providerOverride: "anthropic",
        modelOverride: "claude-opus-4-8",
        inputTokens: 455_804,
        totalTokens: 180_000,
        totalTokensFresh: true,
        usageModelProvider: "openai",
        usageModel: "gpt-small",
      });
      return transcriptPath;
    };

    // 1. sessions.patch RPC while session lane is held between attempts (getQueueSize === 0, isLaneHeld === true).
    const transcriptA = await seedOversizedChat(CHAT_A_KEY, CHAT_A_SESSION_ID);
    const laneA = resolveSessionLane(CHAT_A_KEY);
    await holdLaneForTurn(async () => {
      await enqueueCommandInLane(laneA, async () => {}, { claimsLane: true });
      expect(getQueueSize(laneA)).toBe(0);
      expect(isLaneHeld(laneA)).toBe(true);

      let rpcResult: { ok: boolean; payload?: Record<string, unknown>; error?: unknown } | undefined;
      await runWithTimeout(
        outsideTheTurn(async () => {
          await sessionsHandlers["sessions.patch"]({
            req: { id: "req-patch-held", type: "req", method: "sessions.patch", params: {} },
            params: { key: CHAT_A_KEY, model: "openai/gpt-small" },
            client: backendClient(),
            isWebchatConnect: () => false,
            respond: (ok, payload, error) => {
              rpcResult = { ok, payload: payload as Record<string, unknown> | undefined, error };
            },
            context: gatewayContext,
          });
        }),
      );
      expect(rpcResult?.error).toBeUndefined();
      expect(rpcResult?.ok).toBe(true);
      expect(rpcResult?.payload?.modelRefused).toMatchObject({
        kind: "MODEL_TOO_SMALL",
        candidate: "openai/gpt-small",
      });
      expect(
        readTranscriptRows(transcriptA).filter((row) => row.message?.playerOneSystem?.type === "model-refused"),
      ).toHaveLength(0);
    });
    await enqueueCommandInLane(laneA, async () => {});
    expect(
      readTranscriptRows(transcriptA).filter((row) => row.message?.playerOneSystem?.type === "model-refused"),
    ).toHaveLength(1);

    // 2. applyOperatorSessionPatch while session lane is held between attempts (getQueueSize === 0, isLaneHeld === true).
    const transcriptB = await seedOversizedChat(CHAT_B_KEY, CHAT_B_SESSION_ID);
    const laneB = resolveSessionLane(CHAT_B_KEY);
    await holdLaneForTurn(async () => {
      await enqueueCommandInLane(laneB, async () => {}, { claimsLane: true });
      expect(getQueueSize(laneB)).toBe(0);
      expect(isLaneHeld(laneB)).toBe(true);

      const patched = await runWithTimeout(
        outsideTheTurn(() =>
          applyOperatorSessionPatch({
            key: CHAT_B_KEY,
            patch: { model: "openai/gpt-small" },
            loadGatewayModelCatalog: async () => CATALOG,
          }),
        ),
      );
      expect(patched.ok).toBe(true);
      if (patched.ok) {
        expect(patched.modelRefused).toMatchObject({
          kind: "MODEL_TOO_SMALL",
          candidate: "openai/gpt-small",
        });
      }
      expect(
        readTranscriptRows(transcriptB).filter((row) => row.message?.playerOneSystem?.type === "model-refused"),
      ).toHaveLength(0);
    });
    await enqueueCommandInLane(laneB, async () => {});
    expect(
      readTranscriptRows(transcriptB).filter((row) => row.message?.playerOneSystem?.type === "model-refused"),
    ).toHaveLength(1);
  });
});

/**
 * Proof tests for settling an Inbox entry from inside an active turn of the
 * same chat without deadlocking on the chat's session lane.
 *
 * Designed to run standalone against the pre-fix base as well as with the fix:
 * - On the unfixed code, settling inside a turn that holds the session lane
 *   deadlocks and hits the short deadlock guard.
 * - With the fix, settling never waits for the calling turn, a fresh waiting
 *   reply arrives as its own turn afterwards, and an undeliverable held reply
 *   is plainly shown as not delivered in the chat notice once settled.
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
  observeOperatorReplyAssistantOutput,
  resetOperatorConversationStateForTests,
  syncOperatorReplyTurnDispatch,
} from "../channels/operator/conversation-state.js";
import { answerOwnQuestionHere } from "../channels/operator/own-questions.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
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
import { clearCommandLane, enqueueCommandInLane, resetAllLanes } from "../process/command-queue.js";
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

const WORKER_CHAT_KEY = "agent:worker:chat:72222222-2222-4222-8222-222222222222";
const WORKER_SESSION_ID = "sid-worker-inbox-settle-in-turn";
const CATALOG = [{ id: "gpt-5.4", name: "GPT-5.4", provider: "openai", contextWindow: 128_000 }];
const DEADLOCK_GUARD_MS = 2_500;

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

async function stepDrainUntilSettledOrHeld(maxRounds = 10) {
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

async function runWithDeadlockGuard(work: () => Promise<void>, sessionKey: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let outcome: "done" | "deadlocked";
  try {
    outcome = await Promise.race([
      work().then(() => "done" as const),
      new Promise<"deadlocked">((resolve) => {
        timer = setTimeout(() => resolve("deadlocked"), DEADLOCK_GUARD_MS);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
  if (outcome === "deadlocked") {
    service?.stop();
    clearCommandLane(resolveSessionLane(sessionKey));
    resetAllLanes();
    throw new Error("settling an Inbox entry mid-turn deadlocked on its own session lane");
  }
}

beforeEach(() => {
  fakeNow = Date.now();
  state.agentCommand.mockReset();
  env = createA2aTestEnvironment("inbox-settle-in-turn-");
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

describe("settling an Inbox entry inside an active turn", () => {
  it("does not deadlock when the agent settles an entry during the first reply turn, and delivers a second waiting reply as its own turn", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);
    const asked = await askOperator({
      question: "Ship the release?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      options: ["Ship", "Hold"],
    });

    let markFirstTurnInLane!: () => void;
    const firstTurnInLane = new Promise<void>((resolve) => {
      markFirstTurnInLane = resolve;
    });
    let releaseSecondReplyQueued!: () => void;
    const secondReplyQueued = new Promise<void>((resolve) => {
      releaseSecondReplyQueued = resolve;
    });

    const deliveredReplies: string[] = [];
    let settleResult: Awaited<ReturnType<typeof answerOwnQuestionHere>> | undefined;
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      const sessionKey = opts.sessionKey ?? WORKER_CHAT_KEY;
      await enqueueCommandInLane(resolveSessionLane(sessionKey), async () => {
        const replyText =
          typeof opts.inputSystemEntry?.data?.replyText === "string"
            ? opts.inputSystemEntry.data.replyText
            : (opts.message ?? "");
        deliveredReplies.push(replyText);
        if (deliveredReplies.length === 1) {
          markFirstTurnInLane();
          await secondReplyQueued;
          settleResult = await answerOwnQuestionHere({
            requestId: asked.requestId,
            sessionKey,
            answer: "Ship",
          });
        }
        observeOperatorReplyAssistantOutput({
          sessionKey,
          runId: opts.runId,
          text: `Handled: ${replyText}`,
        });
      });
    });

    service!.start();
    const firstReply = await callOperatorRpc("operator.replyToRequest", {
      requestId: asked.requestId,
      message: "First reply: go ahead and ship it.",
      idempotencyKey: "inbox-in-turn-reply-1",
    });
    expect(firstReply.ok).toBe(true);
    void service!.drainNow();

    await firstTurnInLane;

    const secondReply = await callOperatorRpc("operator.replyToRequest", {
      requestId: asked.requestId,
      message: "Second reply: also tag the changelog.",
      idempotencyKey: "inbox-in-turn-reply-2",
    });
    expect(secondReply.ok).toBe(true);
    expect(
      readQueueRows(WORKER_CHAT_KEY).some(
        (row) => row.idempotency_key === "inbox-in-turn-reply-2" && row.attempts === 0 && !row.delivery_issue,
      ),
    ).toBe(true);

    releaseSecondReplyQueued();

    let aborted = false;
    try {
      await runWithDeadlockGuard(async () => {
        while (!aborted && readQueueRows(WORKER_CHAT_KEY).length > 0) {
          await service!.drainNow();
          await service!.waitForIdle();
          if (aborted || readQueueRows(WORKER_CHAT_KEY).length === 0) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await service!.waitForIdle();
      }, WORKER_CHAT_KEY);
    } finally {
      aborted = true;
    }

    expect(settleResult).toMatchObject({ ok: true, answer: "Ship" });
    expect(getOperatorRequest(asked.requestId)?.status).toBe("answered");
    expect(deliveredReplies).toEqual(["First reply: go ahead and ship it.", "Second reply: also tag the changelog."]);
    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);
    expect(readReceipt(WORKER_CHAT_KEY, "inbox-in-turn-reply-1")?.outcome).toBe("processed");
    expect(readReceipt(WORKER_CHAT_KEY, "inbox-in-turn-reply-2")?.outcome).toBe("processed");
    expect(failureNoticeEntries(transcriptPath)).toHaveLength(0);
  }, 10_000);

  it("shows an undeliverable held reply plainly as not delivered without hanging when the entry settles mid-turn", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);
    const asked = await askOperator({
      question: "Publish the patch notes?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      options: ["Publish", "Hold"],
    });

    state.agentCommand.mockRejectedValue(new Error("provider rejected context before start"));
    const heldReply = await callOperatorRpc("operator.replyToRequest", {
      requestId: asked.requestId,
      message: "Held reply words that must stay visible.",
      idempotencyKey: "inbox-in-turn-held-1",
    });
    expect(heldReply.ok).toBe(true);
    await stepDrainUntilSettledOrHeld();

    const beforeThread = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(beforeThread.payload.conversationState).toBe("not_delivered");
    expect(beforeThread.payload.heldReplies).toEqual([
      expect.objectContaining({
        idempotencyKey: "inbox-in-turn-held-1",
        state: "held",
        words: "Held reply words that must stay visible.",
      }),
    ]);

    let settleResult: Awaited<ReturnType<typeof answerOwnQuestionHere>> | undefined;
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      const sessionKey = opts.sessionKey ?? WORKER_CHAT_KEY;
      await enqueueCommandInLane(resolveSessionLane(sessionKey), async () => {
        settleResult = await answerOwnQuestionHere({
          requestId: asked.requestId,
          sessionKey,
          answer: "Publish",
        });
        observeOperatorReplyAssistantOutput({
          sessionKey,
          runId: opts.runId,
          text: "Published.",
        });
      });
    });

    const liveReply = await callOperatorRpc("operator.replyToRequest", {
      requestId: asked.requestId,
      message: "Go ahead and publish now.",
      idempotencyKey: "inbox-in-turn-held-2",
    });
    expect(liveReply.ok).toBe(true);

    let aborted = false;
    try {
      await runWithDeadlockGuard(async () => {
        while (!aborted && readQueueRows(WORKER_CHAT_KEY).some((row) => !row.delivery_issue)) {
          await service!.drainNow();
          await service!.waitForIdle();
          if (aborted || !readQueueRows(WORKER_CHAT_KEY).some((row) => !row.delivery_issue)) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await service!.waitForIdle();
        await enqueueCommandInLane(resolveSessionLane(WORKER_CHAT_KEY), async () => {});
      }, WORKER_CHAT_KEY);
    } finally {
      aborted = true;
    }

    expect(settleResult).toMatchObject({ ok: true, answer: "Publish" });
    expect(getOperatorRequest(asked.requestId)?.status).toBe("answered");
    expect(readReceipt(WORKER_CHAT_KEY, "inbox-in-turn-held-2")?.outcome).toBe("processed");
    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);
    expect(readReceipt(WORKER_CHAT_KEY, "inbox-in-turn-held-1")?.outcome).toBe("dropped");

    const notices = failureNoticeEntries(transcriptPath);
    expect(notices).toHaveLength(1);
    const noticeMsg = notices[0]?.message as {
      content?: unknown;
      playerOneSystem?: { type?: string; data?: Record<string, unknown> };
    };
    expect(JSON.stringify(noticeMsg.content)).toContain("Held reply words that must stay visible.");
    expect(noticeMsg.playerOneSystem?.data).toMatchObject({
      inboxKind: "reply",
      cardOnly: true,
    });

    const afterThread = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(afterThread.payload.heldReplies).toBeUndefined();
    expect(afterThread.payload.conversationState).not.toBe("not_delivered");
  }, 10_000);
});

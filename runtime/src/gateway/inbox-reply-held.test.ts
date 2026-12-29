/**
 * End-to-end runtime tests for held late-failed Inbox replies and answers:
 *
 * 1. Words-only and file replies that fail terminally before anything starts
 *    stay held in `session_input_queue` (`composer_item = 0`, `delivery_issue`
 *    set), keep words and file names out of the transcript, surface as
 *    `conversationState: "not_delivered"` + `heldReplies` on `operator.inboxThread`
 *    and `operator.inboxList`, and support Try again (new `runDispatchId`) and
 *    Discard (via `sessionInputService.cancel`).
 * 2. Never lost, never twice: turns that already started work (tool / answer)
 *    are never held or offered again; held rows and `workStarted` both survive
 *    a gateway restart.
 * 3. Blocks nobody: chat messages, timers, and teammate messages go straight
 *    past a held Inbox row; held Inbox rows never appear in the chat's
 *    composer queue panel.
 * 4. Limits and outages are waited out before anything is held (#2834).
 * 5. Dismissing (after Undo window), answering another way, or closing an entry
 *    preserves a held reply's words/files in a chat notice and drops the held row.
 * 6. Answers (`returnOperatorAnswerToChat`) that fail late are held too and
 *    resurface in Waiting until retried or discarded.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { readOtherInputSince } from "../agents/bash-tools.exec-wake-other-input.js";
import { createModelFallbackFailureError } from "../agents/model-fallback-failure.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { createGatewaySessionInputDeliveryService } from "../agents/session-input/gateway.js";
import {
  hasQueuedInputFromSender,
  readSessionInputQueue,
  readSessionInputQueueSummaries,
  readSessionInputQueueSummary,
} from "../agents/session-input/queue-view.js";
import {
  countSessionInputQueueRows,
  createSessionInputQueueStore,
  dropQueuedSessionInputsForSession,
  hasActiveQueuedSessionInput,
  hasQueuedSessionInput,
  listHeldFailedComposerQueues,
  readSessionCooldownWait,
  takeQueuedUserInputsForSession,
} from "../agents/session-input/store.js";
import { __clearAllowlistCache } from "../agents/tools/policy/allowlist.js";
import {
  noteOperatorInboxRowHeld,
  noteOperatorInboxRowSettled,
  noteOperatorInboxRowWaiting,
  observeOperatorReplyAssistantOutput,
  resetOperatorConversationStateForTests,
  syncOperatorReplyTurnDispatch,
} from "../channels/operator/conversation-state.js";
import {
  askOperator,
  cancelPromptsForFlowRun,
  claimOperatorRequestAction,
  clearOperatorChannelAdapters,
  closeOperatorRequest,
  finaliseOperatorRequestAction,
  finalizeDuePendingDismissals,
  getOperatorRequest,
  notifyOperator,
  reconcileHeldInboxRepliesOnBoot,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import { installOperatorChatBridge, operatorRequestTurnInput } from "../channels/operator/request-entries.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { WorkspaceAttachmentPreparationError } from "../media-understanding/workspace-attachment-error.js";
import { getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../plugins/runtime/index.js";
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
import { appendSystemEntryInSessionLane } from "./system-entry.js";

const state = vi.hoisted(() => ({
  agentCommand: vi.fn(),
  prepareAttachments: vi.fn(),
}));

vi.mock("../commands/agent.js", () => ({
  agentCommand: state.agentCommand,
  agentCommandFromIngress: state.agentCommand,
}));

const WORKER_CHAT_KEY = "agent:worker:chat:71111111-1111-4111-8111-111111111111";
const WORKER_SESSION_ID = "sid-worker-inbox-held";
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

function registerTestWorkspace(owner: string, agentId: string): { id: string; localPath: string } {
  const id = `ws-${owner}`;
  const localPath = path.join(env.directory, "workspaces", owner);
  fs.mkdirSync(localPath, { recursive: true });
  const nowIso = new Date(fakeNow).toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, ?, 0, ?, 'agent', ?, ?)`,
    )
    .run(id, id, id, localPath, agentId, nowIso, nowIso);
  return { id, localPath };
}

function writeTestWorkspaceFile(workspacePath: string, relativePath: string, body: string): void {
  const target = path.join(workspacePath, ...relativePath.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, body, "utf8");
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

function nonOwnerClient(): GatewayClient {
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: ["operator.read"],
      client: {
        id: "external-client" as GatewayClient["connect"]["client"]["id"],
        mode: GATEWAY_CLIENT_MODES.CLI,
        version: "1.0.0",
        platform: "node",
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

function readQueueRows(sessionKey?: string) {
  const db = getPlayerOneDb();
  const sql = sessionKey
    ? "SELECT delivery_id, session_key, idempotency_key, composer_item, attempts, created_at, available_at, cooldown_until, delivery_issue, last_error, payload_json FROM session_input_queue WHERE session_key = ? ORDER BY created_at ASC, rowid ASC"
    : "SELECT delivery_id, session_key, idempotency_key, composer_item, attempts, created_at, available_at, cooldown_until, delivery_issue, last_error, payload_json FROM session_input_queue ORDER BY created_at ASC, rowid ASC";
  return (sessionKey ? db.prepare(sql).all(sessionKey) : db.prepare(sql).all()) as Array<Record<string, unknown>>;
}

function readReceipt(sessionKey: string, idempotencyKey: string) {
  return getPlayerOneDb()
    .prepare("SELECT outcome FROM session_input_receipts WHERE session_key = ? AND idempotency_key = ?")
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

function hasPersistedUserRow(filePath: string, clientMessageId: string): boolean {
  return readTranscriptEntries(filePath).some((entry) => {
    const msg = entry.message as { role?: string; clientMessageId?: string } | undefined;
    return entry.type === "message" && msg?.role === "user" && msg.clientMessageId === clientMessageId;
  });
}

function failureNoticeEntries(filePath: string): Array<Record<string, unknown>> {
  return readTranscriptEntries(filePath).filter((entry) => {
    const msg = entry.message as { playerOneSystem?: { type?: string } } | undefined;
    return entry.type === "message" && msg?.playerOneSystem?.type === "session-input-failed";
  });
}

function buildServiceAndBridge(opts?: {
  prepareAttachments?: typeof state.prepareAttachments;
}): ReturnType<typeof createGatewaySessionInputDeliveryService> {
  store = createSessionInputQueueStore(getPlayerOneDb());
  const svc = createGatewaySessionInputDeliveryService({
    store,
    subagent: {
      waitForRun: async ({ runId, timeoutMs }) => await waitForAgentRun(runId, timeoutMs ?? 5_000),
    },
    runFromStoredAuthority: runGatewaySubagentFromSessionInput,
    ...(opts?.prepareAttachments ? { prepareAttachments: opts.prepareAttachments as never } : {}),
    onInboxRowHeld: (_item, info) => {
      noteOperatorInboxRowHeld(info);
    },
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
    const active = readQueueRows().filter((row) => !row.delivery_issue);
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
  state.prepareAttachments.mockReset();
  env = createA2aTestEnvironment("inbox-reply-held-");
  setOrchestrationDbPathForTests(path.join(env.directory, "orchestration.db"));
  // `setOrchestrationDbPathForTests` redirects 1p.db to `<path>.1p.db` under VITEST;
  // restore `env.dbPath` so pre-restart writes and `env.restart()` share one 1p.db file.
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

describe("held late-failed Inbox replies and answers", () => {
  it("holds a words-only Inbox reply instead of dropping it, surfaces not_delivered + heldReplies, and supports Try again with a new runDispatchId", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);
    const asked = await askOperator({
      question: "Ship the draft release notes?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      options: ["Ship", "Hold"],
    });

    const seenRunIds: string[] = [];
    let shouldFail = true;
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      if (opts.runId) {
        seenRunIds.push(opts.runId);
      }
      if (shouldFail) {
        throw new Error("provider rejected context before start");
      }
      await appendSystemEntryInSessionLane({
        sessionKey: WORKER_CHAT_KEY,
        type: "operator-request",
        text: opts.inputSystemEntry?.text ?? "reply",
        data: opts.inputSystemEntry?.data,
        idempotencyKey: "inbox-words-reply-1",
      });
      observeOperatorReplyAssistantOutput({
        sessionKey: WORKER_CHAT_KEY,
        runId: opts.runId,
        text: "Got it, holding the notes until tomorrow.",
      });
    });

    const replyRes = await callOperatorRpc("operator.replyToRequest", {
      requestId: asked.requestId,
      message: "Hold until tomorrow morning please.",
      idempotencyKey: "inbox-words-reply-1",
    });
    expect(replyRes.ok).toBe(true);
    const firstRunId = String(replyRes.payload.runId);

    await stepDrainUntilSettledOrHeld();

    // Row stays held in session_input_queue with composer_item = 0 and delivery_issue set.
    const rows = readQueueRows(WORKER_CHAT_KEY);
    expect(rows).toHaveLength(1);
    expect(rows[0].composer_item).toBe(0);
    expect(rows[0].delivery_issue).toBeTruthy();
    expect(rows[0].cooldown_until).toBeNull();
    expect(readReceipt(WORKER_CHAT_KEY, "inbox-words-reply-1")).toBeUndefined();
    expect(failureNoticeEntries(transcriptPath)).toHaveLength(0);

    // operator.inboxThread and operator.listRequests surface conversationState: "not_delivered" and heldReplies.
    const threadRes = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(threadRes.ok).toBe(true);
    expect(threadRes.payload.conversationState).toBe("not_delivered");
    expect((threadRes.payload.request as Record<string, unknown>).conversationState).toBe("not_delivered");
    expect(threadRes.payload.heldReplies).toEqual([
      expect.objectContaining({
        idempotencyKey: "inbox-words-reply-1",
        sessionKey: WORKER_CHAT_KEY,
        kind: "reply",
        state: "held",
        words: "Hold until tomorrow morning please.",
        fileNames: [],
        deliveryIssue: expect.stringContaining("provider rejected context before start"),
      }),
    ]);
    expect((threadRes.payload.heldReplies as Array<Record<string, unknown>>)[0]).not.toHaveProperty(
      "attachmentAtFault",
    );

    const listRes = await callOperatorRpc("operator.inboxListAll", { view: "waiting" });
    expect(listRes.ok).toBe(true);
    const listed = (listRes.payload.requests as Array<Record<string, unknown>>).find((r) => r.id === asked.requestId);
    expect(listed?.conversationState).toBe("not_delivered");

    // Try again mints a new runDispatchId, runs the agent, and transitions to replied.
    shouldFail = false;
    const retryRes = await callOperatorRpc("operator.retryHeldReply", {
      requestId: asked.requestId,
      idempotencyKey: "inbox-words-reply-1",
    });
    expect(retryRes.ok).toBe(true);
    const secondRunId = String(retryRes.payload.runId);
    expect(secondRunId).toBeTruthy();
    expect(secondRunId).not.toBe(firstRunId);

    await stepDrainUntilSettledOrHeld();

    expect(seenRunIds).toContain(secondRunId);
    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);
    expect(readReceipt(WORKER_CHAT_KEY, "inbox-words-reply-1")?.outcome).toBe("processed");

    const afterThread = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(afterThread.ok).toBe(true);
    expect(afterThread.payload.conversationState).toBe("replied");
    expect(afterThread.payload.heldReplies).toBeUndefined();
  });

  it("holds a reply with attached files without writing a user row to the transcript, and marks attachmentAtFault when the file fails preparation", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);
    const ws = registerTestWorkspace("worker", "worker");
    writeTestWorkspaceFile(ws.localPath, "notes/brief.txt", "Quarterly summary");
    writeTestWorkspaceFile(ws.localPath, "voice/clip.webm", "corrupt-audio-bytes");

    const asked = await askOperator({
      question: "Send the brief and voice note?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });

    // 1. Non-audio file reply fails before turn starts -> held with words + fileNames, NO user row in transcript.
    state.agentCommand.mockRejectedValue(new Error("model refused input before start"));
    const fileReply = await callOperatorRpc("operator.replyToRequest", {
      requestId: asked.requestId,
      message: "Here is the brief.",
      idempotencyKey: "inbox-file-reply-1",
      attachments: [
        {
          workspaceId: ws.id,
          path: "notes/brief.txt",
          fileName: "brief.txt",
          mimeType: "text/plain",
          size: 17,
        },
      ],
    });
    expect(fileReply.ok).toBe(true);

    await stepDrainUntilSettledOrHeld();

    expect(hasPersistedUserRow(transcriptPath, "inbox-file-reply-1")).toBe(false);
    const thread1 = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(thread1.payload.conversationState).toBe("not_delivered");
    expect(thread1.payload.heldReplies).toEqual([
      expect.objectContaining({
        idempotencyKey: "inbox-file-reply-1",
        kind: "reply",
        words: "Here is the brief.",
        fileNames: ["brief.txt"],
      }),
    ]);

    // Discard uses service.cancel, drops the row, and clears not_delivered.
    const discardRes = await callOperatorRpc("operator.discardHeldReply", {
      requestId: asked.requestId,
      idempotencyKey: "inbox-file-reply-1",
    });
    expect(discardRes.ok).toBe(true);
    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);
    expect(readReceipt(WORKER_CHAT_KEY, "inbox-file-reply-1")?.outcome).toBe("dropped");
    const afterDiscard = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(afterDiscard.payload.conversationState).toBeUndefined();
    expect(afterDiscard.payload.heldReplies).toBeUndefined();

    // 2. Voice recording fails preparation with malformed_audio -> held immediately with attachmentAtFault: true.
    service?.stop();
    state.prepareAttachments.mockRejectedValue(
      new WorkspaceAttachmentPreparationError("malformed_audio", "Workspace attachment is not valid audio"),
    );
    service = buildServiceAndBridge({ prepareAttachments: state.prepareAttachments });

    const audioReply = await callOperatorRpc("operator.replyToRequest", {
      requestId: asked.requestId,
      message: "Quick voice note about the brief.",
      idempotencyKey: "inbox-audio-reply-2",
      attachments: [
        {
          workspaceId: ws.id,
          path: "voice/clip.webm",
          fileName: "clip.webm",
          mimeType: "audio/webm",
          size: 19,
          origin: "voice-recorder",
        },
      ],
    });
    expect(audioReply.ok).toBe(true);

    await stepDrainUntilSettledOrHeld();

    expect(state.prepareAttachments).toHaveBeenCalledTimes(1);
    const thread2 = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(thread2.payload.conversationState).toBe("not_delivered");
    expect(thread2.payload.heldReplies).toEqual([
      expect.objectContaining({
        idempotencyKey: "inbox-audio-reply-2",
        kind: "reply",
        words: "Quick voice note about the brief.",
        fileNames: ["clip.webm"],
        deliveryIssue: "Workspace attachment is not valid audio",
        attachmentAtFault: true,
      }),
    ]);
  });

  it("never holds a reply whose turn already started work, and preserves held state across a restart", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);
    const asked = await askOperator({
      question: "Run the cleanup?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });

    // Part A: fails AFTER calling a tool -> stopped partway, NOT held.
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      emitAgentEvent({
        runId: opts.runId!,
        stream: "tool",
        data: { phase: "start", name: "exec", toolCallId: "tc-1" },
      });
      throw new Error("upstream dropped after tool call");
    });

    const startedReply = await callOperatorRpc("operator.replyToRequest", {
      requestId: asked.requestId,
      message: "Yes, run cleanup now.",
      idempotencyKey: "inbox-started-reply",
    });
    expect(startedReply.ok).toBe(true);
    await stepDrainUntilSettledOrHeld();

    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);
    expect(readReceipt(WORKER_CHAT_KEY, "inbox-started-reply")?.outcome).toBe("dropped");
    const afterPartway = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(afterPartway.payload.conversationState).not.toBe("not_delivered");
    expect(afterPartway.payload.heldReplies).toBeUndefined();
    expect(failureNoticeEntries(transcriptPath).length).toBeGreaterThanOrEqual(1);

    // Part B: fails before anything starts -> held, then gateway restarts -> stays held, never re-claimed automatically.
    state.agentCommand.mockReset();
    state.agentCommand.mockRejectedValue(new Error("refused before start"));
    const heldReply = await callOperatorRpc("operator.replyToRequest", {
      requestId: asked.requestId,
      message: "Second reply before restart.",
      idempotencyKey: "inbox-restart-held-reply",
    });
    expect(heldReply.ok).toBe(true);
    await stepDrainUntilSettledOrHeld();

    // Simulate gateway restart: close and reopen 1p.db with a fresh service instance.
    service?.stop();
    state.agentCommand.mockReset();
    env.restart();
    // Guard against DB-path drift: a row persisted before restart must still be present after reopening 1p.db.
    expect(readQueueRows(WORKER_CHAT_KEY).map((r) => r.idempotency_key)).toContain("inbox-restart-held-reply");
    service = buildServiceAndBridge();
    service.start();
    await service.drainNow();
    await service.waitForIdle();

    expect(state.agentCommand).not.toHaveBeenCalled();
    const afterRestart = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(afterRestart.payload.conversationState).toBe("not_delivered");
    expect(afterRestart.payload.heldReplies).toEqual([
      expect.objectContaining({
        idempotencyKey: "inbox-restart-held-reply",
        words: "Second reply before restart.",
      }),
    ]);
  });

  it("never blocks chat messages, timers, or teammate messages and stays out of the chat queue panel", async () => {
    await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);
    const asked = await askOperator({
      question: "Review the plan?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });

    const deliveredKeys: string[] = [];
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      if (opts.inputSystemEntry?.type === "operator-request") {
        throw new Error("inbox reply rejected");
      }
      deliveredKeys.push(opts.message ?? opts.inputSystemEntry?.text ?? "ok");
    });

    await callOperatorRpc("operator.replyToRequest", {
      requestId: asked.requestId,
      message: "Held inbox reply.",
      idempotencyKey: "inbox-held-nonblocking",
    });
    await stepDrainUntilSettledOrHeld();

    // Must not appear in chat's composer queue panel or held composer queues, and must not mark chat active.
    expect(service!.getComposerQueueSnapshot(WORKER_CHAT_KEY).items).toHaveLength(0);
    expect(listHeldFailedComposerQueues(getPlayerOneDb())).toHaveLength(0);
    expect(hasActiveQueuedSessionInput(getPlayerOneDb(), WORKER_CHAT_KEY, fakeNow)).toBe(false);

    // Enqueue a chat composer message, a timer callback, and a teammate message behind the held Inbox reply.
    service!.enqueueComposerMessage({
      delivery: {
        sessionKey: WORKER_CHAT_KEY,
        idempotencyKey: "chat-msg-after-held",
        input: { kind: "user", text: "Ordinary chat message" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });
    await service!.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: "timer:after-held:1",
      input: { kind: "system", type: "timer-callback", text: "Scheduled timer fired" },
    });
    await service!.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: "teammate:after-held:1",
      steerMode: "interrupt",
      input: {
        kind: "user",
        text: "Teammate update",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main" },
      },
    });

    await stepDrainUntilSettledOrHeld();

    expect(deliveredKeys).toEqual(
      expect.arrayContaining(["Ordinary chat message", "Scheduled timer fired", "Teammate update"]),
    );
    // Held Inbox reply is still safely held.
    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(1);
    expect(readQueueRows(WORKER_CHAT_KEY)[0].idempotency_key).toBe("inbox-held-nonblocking");
  });

  it("waits out a model outage (#2834) without showing not_delivered, and holds only once the outage window expires", async () => {
    await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);
    const asked = await askOperator({
      question: "Proceed with staging?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });

    const outageError = createModelFallbackFailureError({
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
    });
    state.agentCommand.mockRejectedValue(outageError);

    await callOperatorRpc("operator.replyToRequest", {
      requestId: asked.requestId,
      message: "Yes, proceed once models are back.",
      idempotencyKey: "inbox-outage-reply",
    });

    service!.start();
    await service!.drainNow();
    await service!.waitForIdle();

    // During the outage wait: parked with cooldown_until = 0, NO delivery_issue, NOT "not_delivered".
    // Thread exposes it with state: "waiting", nextAttemptAt, outage: true; list row stays "answering"
    // with nextAttemptAt even past the 10-minute no_reply_yet threshold.
    const waitingRows = readQueueRows(WORKER_CHAT_KEY);
    expect(waitingRows).toHaveLength(1);
    expect(waitingRows[0].cooldown_until).toBe(0);
    expect(waitingRows[0].delivery_issue).toBeNull();
    const midOutageThread = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(midOutageThread.payload.conversationState).toBe("answering");
    expect((midOutageThread.payload.request as Record<string, unknown>).nextAttemptAt).toEqual(expect.any(String));
    expect(midOutageThread.payload.heldReplies).toEqual([
      expect.objectContaining({
        idempotencyKey: "inbox-outage-reply",
        kind: "reply",
        state: "waiting",
        words: "Yes, proceed once models are back.",
        fileNames: [],
        outage: true,
        nextAttemptAt: expect.any(String),
      }),
    ]);

    // Advance replyTurnAt past 15 minutes (beyond 10-min no_reply_yet mark, still inside 24h outage wait):
    // must STILL stay "answering" with nextAttemptAt, never "no_reply_yet".
    const waitUntilAfter15m = fakeNow + 15 * 60_000;
    getOrchestrationDb()
      .prepare("UPDATE operator_requests SET replyTurnAt = ? WHERE id = ?")
      .run(new Date(Date.now() - 15 * 60_000).toISOString(), asked.requestId);
    getPlayerOneDb()
      .prepare("UPDATE session_input_queue SET available_at = ? WHERE idempotency_key = ?")
      .run(waitUntilAfter15m + 5 * 60_000, "inbox-outage-reply");
    const fifteenMinLaterThread = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(fifteenMinLaterThread.payload.conversationState).toBe("answering");
    expect((fifteenMinLaterThread.payload.request as Record<string, unknown>).conversationState).toBe("answering");
    expect((fifteenMinLaterThread.payload.request as Record<string, unknown>).nextAttemptAt).toBe(
      new Date(waitUntilAfter15m + 5 * 60_000).toISOString(),
    );

    // "Run now" on a waiting row via operator.retryHeldReply pulls it forward immediately
    // AND refreshes replyTurnAt so conversationState stays "answering" (never flickers to "no_reply_yet").
    const runNowRes = await callOperatorRpc("operator.retryHeldReply", {
      requestId: asked.requestId,
      idempotencyKey: "inbox-outage-reply",
    });
    expect(runNowRes.ok).toBe(true);
    const pulledRows = readQueueRows(WORKER_CHAT_KEY);
    expect(pulledRows[0].cooldown_until).toBeNull();
    expect(Number(pulledRows[0].available_at)).toBeLessThanOrEqual(fakeNow);
    const rightAfterRunNow = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(rightAfterRunNow.payload.conversationState).toBe("answering");

    // Advance past the 24-hour outage window and drain the final retries -> now held as not_delivered.
    fakeNow += 24 * 60 * 60_000 + 60_000;
    await stepDrainUntilSettledOrHeld(5);

    const heldThread = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(heldThread.payload.conversationState).toBe("not_delivered");
    expect((heldThread.payload.request as Record<string, unknown>).nextAttemptAt).toBeUndefined();
    expect(heldThread.payload.heldReplies).toEqual([
      expect.objectContaining({
        idempotencyKey: "inbox-outage-reply",
        state: "held",
        words: "Yes, proceed once models are back.",
      }),
    ]);
  });

  it("preserves held reply words in a chat notice and drops the queue row when an entry is finalised-dismissed, answered, or closed (keeping it intact through Undo)", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);

    // 1. Dismiss with Undo window -> Undo keeps held reply -> finalised dismiss preserves notice & drops row.
    const ask1 = await askOperator({
      question: "Entry to dismiss?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    state.agentCommand.mockRejectedValue(new Error("refused before start"));
    await callOperatorRpc("operator.replyToRequest", {
      requestId: ask1.requestId,
      message: "Do not lose these dismissed-entry words.",
      idempotencyKey: "inbox-dismiss-held-1",
    });
    await stepDrainUntilSettledOrHeld();

    const dismissPending = await callOperatorRpc("operator.dismissRequest", {
      requestId: ask1.requestId,
      undoWindowMs: 10_000,
    });
    expect(dismissPending.ok).toBe(true);
    // During Undo window, held row is still intact.
    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(1);

    const undoRes = await callOperatorRpc("operator.undoDismiss", { requestId: ask1.requestId });
    expect(undoRes.ok).toBe(true);
    expect((await callOperatorRpc("operator.inboxThreadAll", { id: ask1.requestId })).payload.conversationState).toBe(
      "not_delivered",
    );

    // Now finalise dismissal immediately (undoWindowMs: 0).
    const dismissFinal = await callOperatorRpc("operator.dismissRequest", {
      requestId: ask1.requestId,
      undoWindowMs: 0,
    });
    expect(dismissFinal.ok).toBe(true);
    await finalizeDuePendingDismissals();

    expect(readQueueRows(WORKER_CHAT_KEY).filter((r) => r.idempotency_key === "inbox-dismiss-held-1")).toHaveLength(0);
    expect(readReceipt(WORKER_CHAT_KEY, "inbox-dismiss-held-1")?.outcome).toBe("dropped");
    const notices1 = failureNoticeEntries(transcriptPath);
    expect(notices1.some((e) => JSON.stringify(e.message).includes("Do not lose these dismissed-entry words."))).toBe(
      true,
    );

    // 2. Entry answered another way -> held reply preserved in notice and dropped; entry settles cleanly.
    const ask2 = await askOperator({
      question: "Entry to answer?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      options: ["Yes", "No"],
    });
    await callOperatorRpc("operator.replyToRequest", {
      requestId: ask2.requestId,
      message: "Reply held before answering.",
      idempotencyKey: "inbox-answer-clears-held-2",
    });
    await stepDrainUntilSettledOrHeld();

    // Let the answer turn itself succeed so we test the held reply's settlement cleanly.
    state.agentCommand.mockResolvedValue(undefined);
    const answered = await callOperatorRpc("operator.respondToRequest", {
      requestId: ask2.requestId,
      answer: "Yes",
    });
    expect(answered.ok).toBe(true);
    expect(
      readQueueRows(WORKER_CHAT_KEY).filter((r) => r.idempotency_key === "inbox-answer-clears-held-2"),
    ).toHaveLength(0);
    expect(
      failureNoticeEntries(transcriptPath).some((e) =>
        JSON.stringify(e.message).includes("Reply held before answering."),
      ),
    ).toBe(true);

    // 3. Entry closed by agent -> held reply preserved in notice and dropped.
    const ask3 = await askOperator({
      question: "Entry to close?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    state.agentCommand.mockRejectedValue(new Error("refused before start"));
    await callOperatorRpc("operator.replyToRequest", {
      requestId: ask3.requestId,
      message: "Reply held before close.",
      idempotencyKey: "inbox-close-clears-held-3",
    });
    await stepDrainUntilSettledOrHeld();

    const closed = await closeOperatorRequest({
      requestId: ask3.requestId,
      outcome: "Resolved elsewhere",
      closedBySessionKey: WORKER_CHAT_KEY,
    });
    expect(closed.ok).toBe(true);
    expect(
      readQueueRows(WORKER_CHAT_KEY).filter((r) => r.idempotency_key === "inbox-close-clears-held-3"),
    ).toHaveLength(0);
    expect(
      failureNoticeEntries(transcriptPath).some((e) => JSON.stringify(e.message).includes("Reply held before close.")),
    ).toBe(true);
  });

  it("holds a failed Inbox answer (returnOperatorAnswerToChat), resurfaces the entry in Waiting, and clears unread when Try again succeeds", async () => {
    await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);
    const asked = await askOperator({
      question: "Approve the invoice?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      options: ["Approve", "Reject"],
    });

    let failAnswer = true;
    state.agentCommand.mockImplementation(async () => {
      if (failAnswer) {
        throw new Error("answer turn rejected before start");
      }
    });

    const answered = await callOperatorRpc("operator.respondToRequest", {
      requestId: asked.requestId,
      answer: "Approve",
    });
    expect(answered.ok).toBe(true);

    await stepDrainUntilSettledOrHeld();

    // Entry resurfaces in Waiting (noticeUnread = 1) with conversationState: "not_delivered" and held answer.
    // Opening the entry (`operator.markNoticesRead`) must NOT drop it back into History while the answer is still held.
    expect(getOperatorRequest(asked.requestId)?.unread).toBe(true);
    await callOperatorRpc("operator.markNoticesRead", { ids: [asked.requestId] });
    expect(getOperatorRequest(asked.requestId)?.unread).toBe(true);
    const waiting = await callOperatorRpc("operator.inboxListAll", { view: "waiting" });
    const row = (waiting.payload.requests as Array<Record<string, unknown>>).find((r) => r.id === asked.requestId);
    expect(row?.conversationState).toBe("not_delivered");

    const thread = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(thread.payload.conversationState).toBe("not_delivered");
    expect(thread.payload.heldReplies).toEqual([
      expect.objectContaining({
        kind: "answer",
        words: "Approve",
        fileNames: [],
        deliveryIssue: expect.stringContaining("answer turn rejected before start"),
      }),
    ]);

    // Non-owner callers are refused retry and discard, and a mismatched requestId cannot touch another entry's held row.
    const otherAsk = await askOperator({
      question: "Unrelated entry?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    const heldDeliveryId = String((thread.payload.heldReplies as Array<Record<string, unknown>>)[0]?.deliveryId);
    expect(
      (
        await callOperatorRpc("operator.retryHeldReply", {
          requestId: otherAsk.requestId,
          deliveryId: heldDeliveryId,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await callOperatorRpc("operator.discardHeldReply", {
          requestId: otherAsk.requestId,
          deliveryId: heldDeliveryId,
        })
      ).ok,
    ).toBe(false);
    expect(
      (await callOperatorRpc("operator.retryHeldReply", { requestId: asked.requestId }, nonOwnerClient())).ok,
    ).toBe(false);
    expect(
      (await callOperatorRpc("operator.discardHeldReply", { requestId: asked.requestId }, nonOwnerClient())).ok,
    ).toBe(false);

    // Try again delivers the answer and returns the settled entry to History (unread cleared).
    failAnswer = false;
    const retried = await callOperatorRpc("operator.retryHeldReply", { requestId: asked.requestId });
    expect(retried.ok).toBe(true);
    await stepDrainUntilSettledOrHeld();

    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);
    expect(getOperatorRequest(asked.requestId)?.unread).toBeUndefined();
    const afterThread = await callOperatorRpc("operator.inboxThreadAll", { id: asked.requestId });
    expect(afterThread.payload.conversationState).toBeUndefined();
    expect(afterThread.payload.heldReplies).toBeUndefined();
  });

  it("restores a hidden held answer on boot without ever touching live or held replies on unread notice entries, and syncs retry runId across crashes", async () => {
    await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);

    // 1. Crash between holdInboxItem (1p.db) and noteOperatorInboxRowHeld (orchestration.db) on an answered entry.
    const askAnswer = await askOperator({
      question: "Approve budget?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      options: ["Approve", "Reject"],
    });
    state.agentCommand.mockRejectedValue(new Error("answer rejected before start"));
    await callOperatorRpc("operator.respondToRequest", { requestId: askAnswer.requestId, answer: "Approve" });
    await stepDrainUntilSettledOrHeld();

    // Simulate crash that left noticeUnread = 0 in orchestration.db while the answer is held in 1p.db.
    getOrchestrationDb().prepare("UPDATE operator_requests SET noticeUnread = 0 WHERE id = ?").run(askAnswer.requestId);
    expect(getOperatorRequest(askAnswer.requestId)?.unread).toBeUndefined();

    // 2. Unread info/notice entry (status='cancelled', cancelReason='notify_only', noticeUnread=1) takes replies:
    //    reconcileHeldInboxRepliesOnBoot MUST NOT cancel or settle a live/queued reply on it!
    const notice = await notifyOperator({
      message: "Nightly backup finished.",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      showInBell: true,
    });
    state.agentCommand.mockReset();
    service?.stop();
    const noticeReply = await callOperatorRpc("operator.replyToRequest", {
      requestId: notice.requestId,
      message: "Thanks, verify the checksum too.",
      idempotencyKey: "inbox-unread-notice-live-reply-1",
    });
    expect(noticeReply.ok).toBe(true);

    // Boot reconcile restores the hidden held answer AND leaves the unread notice's live reply untouched!
    const reconciled = reconcileHeldInboxRepliesOnBoot();
    expect(reconciled.restoredUnread).toBe(1);
    expect(getOperatorRequest(askAnswer.requestId)?.unread).toBe(true);
    expect(
      readQueueRows(WORKER_CHAT_KEY).filter((r) => r.idempotency_key === "inbox-unread-notice-live-reply-1"),
    ).toHaveLength(1);

    // Draining the unread notice's live reply syncs replyTurnRunId (even though status is 'cancelled', noticeUnread=1)
    // and transitions cleanly to "replied".
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      observeOperatorReplyAssistantOutput({
        sessionKey: WORKER_CHAT_KEY,
        runId: opts.runId,
        text: "Checksum verified.",
      });
    });
    await stepDrainUntilSettledOrHeld();
    expect(readReceipt(WORKER_CHAT_KEY, "inbox-unread-notice-live-reply-1")?.outcome).toBe("processed");
    const afterNoticeReply = await callOperatorRpc("operator.inboxThreadAll", { id: notice.requestId });
    expect(afterNoticeReply.payload.conversationState).toBe("replied");

    // 3. Crash between retryHeldInboxItem (1p.db new runDispatchId) and orchestration.db replyTurnRunId update.
    const askRetryCrash = await askOperator({
      question: "Retry across crash?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    state.agentCommand.mockRejectedValue(new Error("refused before start"));
    await callOperatorRpc("operator.replyToRequest", {
      requestId: askRetryCrash.requestId,
      message: "Retry me after a crash between DBs.",
      idempotencyKey: "inbox-retry-crash-1",
    });
    await stepDrainUntilSettledOrHeld();

    // Commit new runDispatchId directly in 1p.db without updating orchestration.db (simulating crash between them).
    const directRetry = service!.retryHeldInboxItem({
      requestId: askRetryCrash.requestId,
      idempotencyKey: "inbox-retry-crash-1",
    });
    expect(directRetry.retried).toBe(true);
    const newRunId = directRetry.retried ? directRetry.runDispatchId : "";
    expect(getOperatorRequest(askRetryCrash.requestId)?.replyTurnRunId).not.toBe(newRunId);

    // Restart service and let the retried row run: onInboxReplyDispatching syncs replyTurnRunId before dispatch,
    // so observeOperatorReplyAssistantOutput matches and transitions the entry cleanly to "replied".
    service?.stop();
    env.restart();
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      observeOperatorReplyAssistantOutput({
        sessionKey: WORKER_CHAT_KEY,
        runId: opts.runId,
        text: "Received after crash sync.",
      });
    });
    service = buildServiceAndBridge();
    await stepDrainUntilSettledOrHeld();

    const afterRetryCrash = await callOperatorRpc("operator.inboxThreadAll", { id: askRetryCrash.requestId });
    expect(afterRetryCrash.payload.conversationState).toBe("replied");
    expect(getOperatorRequest(askRetryCrash.requestId)?.replyTurnRunId).toBe(newRunId);
  });

  it("preserves created_at and attempts=1 on retry so an earlier persisted delivery can never be sent twice", async () => {
    await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);

    // 1. Retrying a held row preserves original created_at and caps attempts at 1 (mayHaveRun stays true):
    //    if an earlier delivery had already reached the transcript, retry settles processed without running agentCommand.
    const askNoDouble = await askOperator({
      question: "Never double-send?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    state.agentCommand.mockRejectedValue(new Error("refused before start"));
    await callOperatorRpc("operator.replyToRequest", {
      requestId: askNoDouble.requestId,
      message: "Do not send me twice.",
      idempotencyKey: "inbox-no-double-send-1",
    });
    await stepDrainUntilSettledOrHeld();

    const beforeRetryRow = readQueueRows(WORKER_CHAT_KEY).find((r) => r.idempotency_key === "inbox-no-double-send-1");
    expect(beforeRetryRow).toBeDefined();
    const originalCreatedAt = Number(beforeRetryRow!.created_at);

    // Simulate the transcript already holding that exact idempotencyKey before the operator clicks Try again.
    await appendSystemEntryInSessionLane({
      sessionKey: WORKER_CHAT_KEY,
      type: "operator-request",
      text: "Do not send me twice.",
      idempotencyKey: "inbox-no-double-send-1",
      now: fakeNow,
    });

    fakeNow += 120_000;
    state.agentCommand.mockReset();
    state.agentCommand.mockResolvedValue(undefined);
    const retried = await callOperatorRpc("operator.retryHeldReply", {
      requestId: askNoDouble.requestId,
      idempotencyKey: "inbox-no-double-send-1",
    });
    expect(retried.ok).toBe(true);

    const afterRetryRow = readQueueRows(WORKER_CHAT_KEY).find((r) => r.idempotency_key === "inbox-no-double-send-1");
    expect(Number(afterRetryRow?.created_at)).toBe(originalCreatedAt);
    expect(Number(afterRetryRow?.attempts)).toBe(1);

    await stepDrainUntilSettledOrHeld();
    expect(state.agentCommand).not.toHaveBeenCalled();
    expect(readReceipt(WORKER_CHAT_KEY, "inbox-no-double-send-1")?.outcome).toBe("processed");
  });

  it("never holds an Inbox reply that already persisted in the transcript before a late failure", async () => {
    await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);

    const askPersisted = await askOperator({
      question: "Already persisted?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    state.agentCommand.mockImplementation(async (opts: MockAgentCommandOpts) => {
      await appendSystemEntryInSessionLane({
        sessionKey: WORKER_CHAT_KEY,
        type: "operator-request",
        text: opts.inputSystemEntry?.text ?? "already persisted reply",
        data: opts.inputSystemEntry?.data,
        idempotencyKey: "inbox-already-persisted-1",
      });
      throw new Error("late error after transcript write");
    });
    await callOperatorRpc("operator.replyToRequest", {
      requestId: askPersisted.requestId,
      message: "Already in transcript.",
      idempotencyKey: "inbox-already-persisted-1",
    });
    await stepDrainUntilSettledOrHeld();

    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);
    expect(readReceipt(WORKER_CHAT_KEY, "inbox-already-persisted-1")?.outcome).toBe("processed");
  });

  it("hides held Inbox rows from all secondary queue readers (including store.countQueued) and keeps already-held rows intact across halt and takeover", async () => {
    await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);
    const ws = registerTestWorkspace("worker", "worker");
    writeTestWorkspaceFile(ws.localPath, "docs/plan.txt", "Plan notes");

    // 1. Words-only held reply: exercises `readOtherInputSince`'s `AND NOT heldInboxRowSql` clause
    //    without `agent.ts`'s `external_user` admission stamping `session_index.lastExternalUserAt`.
    const askHeldWords = await askOperator({
      question: "Held words reply?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    state.agentCommand.mockRejectedValue(new Error("refused before start"));
    await callOperatorRpc("operator.replyToRequest", {
      requestId: askHeldWords.requestId,
      message: "Held words-only reply.",
      idempotencyKey: "inbox-held-secondary-words-1",
    });
    await stepDrainUntilSettledOrHeld();

    const db = getPlayerOneDb();
    expect(readOtherInputSince(db, WORKER_CHAT_KEY, fakeNow - 60_000)).toBe(false);

    // 2. With-file (`kind: "user"`) held reply alongside it: every queue reader, takeover, and halt ignores both.
    const askHeld = await askOperator({
      question: "Held file reply?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    await callOperatorRpc("operator.replyToRequest", {
      requestId: askHeld.requestId,
      message: "Held file reply words.",
      idempotencyKey: "inbox-held-secondary-1",
      attachments: [
        { workspaceId: ws.id, path: "docs/plan.txt", fileName: "plan.txt", mimeType: "text/plain", size: 10 },
      ],
    });
    await stepDrainUntilSettledOrHeld();

    expect(hasQueuedSessionInput(db, WORKER_CHAT_KEY)).toBe(false);
    expect(countSessionInputQueueRows(db, WORKER_CHAT_KEY)).toBe(0);
    expect(store!.countQueued(WORKER_CHAT_KEY)).toBe(0);
    expect(store!.countQueued()).toBe(0);
    expect(readSessionCooldownWait(db, WORKER_CHAT_KEY, fakeNow)).toBeNull();
    expect(readSessionInputQueue(db, WORKER_CHAT_KEY, { now: fakeNow }).count).toBe(0);
    expect(readSessionInputQueueSummary(db, WORKER_CHAT_KEY, { now: fakeNow })).toBeUndefined();
    expect(readSessionInputQueueSummaries(db, [WORKER_CHAT_KEY], { now: fakeNow }).size).toBe(0);
    expect(hasQueuedInputFromSender(db, WORKER_CHAT_KEY, WORKER_CHAT_KEY)).toBe(false);

    // Enqueue an ordinary user message beside the already-held Inbox replies -> takeover takes ONLY the ordinary one.
    await service!.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: "ordinary-user-msg-takeover",
      input: { kind: "user", text: "Ordinary teammate message" },
    });
    expect(store!.countQueued(WORKER_CHAT_KEY)).toBe(1);

    const takenKeys: string[] = [];
    takeQueuedUserInputsForSession(db, WORKER_CHAT_KEY, {
      canTake: () => true,
      onTaken: (row) => takenKeys.push(row.idempotencyKey),
      now: fakeNow,
    });
    expect(takenKeys).toEqual(["ordinary-user-msg-takeover"]);
    expect(readQueueRows(WORKER_CHAT_KEY).map((r) => r.idempotency_key)).toEqual([
      "inbox-held-secondary-words-1",
      "inbox-held-secondary-1",
    ]);

    // Enqueue an ordinary queued timer beside the already-held Inbox replies -> halt drops ONLY the ordinary row
    // and leaves the already-held Inbox replies untouched.
    await service!.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: "ordinary-timer-halt",
      input: { kind: "system", type: "timer-callback", text: "Timer before halt" },
    });
    const droppedOnHalt = dropQueuedSessionInputsForSession(db, WORKER_CHAT_KEY, {
      queuedBefore: fakeNow + 10_000,
      now: fakeNow,
    });
    expect(droppedOnHalt.dropped).toBe(1);
    expect(readQueueRows(WORKER_CHAT_KEY).map((r) => r.idempotency_key)).toEqual([
      "inbox-held-secondary-words-1",
      "inbox-held-secondary-1",
    ]);
    expect(
      (await callOperatorRpc("operator.inboxThreadAll", { id: askHeldWords.requestId })).payload.conversationState,
    ).toBe("not_delivered");
    expect(
      (await callOperatorRpc("operator.inboxThreadAll", { id: askHeld.requestId })).payload.conversationState,
    ).toBe("not_delivered");
  });

  it("settles waiting outage replies on dismissal/answer/close, settles held replies on action-open and flow-cancel, and refuses heldUntil entries", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID);
    const outageError = createModelFallbackFailureError({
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
    });

    // 1. Waiting outage reply settled when entry is finalised-dismissed -> notice written, row dropped.
    const askWaitingDismiss = await askOperator({
      question: "Dismiss while waiting?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    state.agentCommand.mockRejectedValue(outageError);
    await callOperatorRpc("operator.replyToRequest", {
      requestId: askWaitingDismiss.requestId,
      message: "Waiting words on dismissed entry.",
      idempotencyKey: "inbox-waiting-dismiss-1",
    });
    service!.start();
    await service!.drainNow();
    await service!.waitForIdle();
    expect(readQueueRows(WORKER_CHAT_KEY).filter((r) => r.idempotency_key === "inbox-waiting-dismiss-1")).toHaveLength(
      1,
    );

    await callOperatorRpc("operator.dismissRequest", { requestId: askWaitingDismiss.requestId, undoWindowMs: 0 });
    await finalizeDuePendingDismissals();
    expect(readQueueRows(WORKER_CHAT_KEY).filter((r) => r.idempotency_key === "inbox-waiting-dismiss-1")).toHaveLength(
      0,
    );
    expect(
      failureNoticeEntries(transcriptPath).some((e) =>
        JSON.stringify(e.message).includes("Waiting words on dismissed entry."),
      ),
    ).toBe(true);

    // 2. finaliseOperatorRequestAction settles held replies on action-opened entries.
    const askAction = await askOperator({
      question: "Open action while held?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
      action: { kind: "open_chat", agentId: "worker", prompt: "Continue in chat", label: "Open chat" },
    });
    state.agentCommand.mockRejectedValue(new Error("refused before start"));
    await callOperatorRpc("operator.replyToRequest", {
      requestId: askAction.requestId,
      message: "Held words before action opened.",
      idempotencyKey: "inbox-action-held-1",
    });
    await stepDrainUntilSettledOrHeld();
    const claimed = claimOperatorRequestAction({ requestId: askAction.requestId });
    expect(claimed.ok).toBe(true);
    if (claimed.ok) {
      const finalised = await finaliseOperatorRequestAction({
        requestId: askAction.requestId,
        claimToken: claimed.claim.claimToken,
      });
      expect(finalised.ok).toBe(true);
    }
    expect(readQueueRows(WORKER_CHAT_KEY).filter((r) => r.idempotency_key === "inbox-action-held-1")).toHaveLength(0);
    expect(
      failureNoticeEntries(transcriptPath).some((e) =>
        JSON.stringify(e.message).includes("Held words before action opened."),
      ),
    ).toBe(true);

    // 3. cancelPromptsForFlowRun settles held replies on flow-sourced entries.
    const askFlow = await askOperator({
      question: "Flow question while held?",
      source: {
        kind: "flow",
        runId: "flow-run-42",
        dispatchId: "dispatch-42",
        stepName: "step-1",
        ownerAgentId: "worker",
      },
      replyTo: WORKER_CHAT_KEY,
    });
    await callOperatorRpc("operator.replyToRequest", {
      requestId: askFlow.requestId,
      message: "Held words before flow cancelled.",
      idempotencyKey: "inbox-flow-held-1",
    });
    await stepDrainUntilSettledOrHeld();
    const cancelledFlow = await cancelPromptsForFlowRun("flow-run-42", "flow_cancelled");
    expect(cancelledFlow.cancelled).toBe(1);
    expect(readQueueRows(WORKER_CHAT_KEY).filter((r) => r.idempotency_key === "inbox-flow-held-1")).toHaveLength(0);
    expect(
      failureNoticeEntries(transcriptPath).some((e) =>
        JSON.stringify(e.message).includes("Held words before flow cancelled."),
      ),
    ).toBe(true);

    // 4. Entries with heldUntil set refuse retryHeldReply and discardHeldReply (matching handleInboxThread).
    const askHeldUntil = await askOperator({
      question: "Deferred question?",
      source: { kind: "agent", agentId: "worker", sessionKey: WORKER_CHAT_KEY },
    });
    getOrchestrationDb()
      .prepare("UPDATE operator_requests SET heldUntil = ? WHERE id = ?")
      .run(new Date(fakeNow + 3_600_000).toISOString(), askHeldUntil.requestId);
    expect((await callOperatorRpc("operator.retryHeldReply", { requestId: askHeldUntil.requestId })).ok).toBe(false);
    expect((await callOperatorRpc("operator.discardHeldReply", { requestId: askHeldUntil.requestId })).ok).toBe(false);
  });
});

/**
 * Tests for the user-row retry hold:
 *
 * When a queued `session-input` `kind: "user"` message (an embedded teammate
 * message, a composer message queued while busy, or a file reply) fails BEFORE
 * anything of its turn started, `persistChatRequestFailureInSessionLane` and
 * `persistFailedUserTurn` must not stamp a failed user row with
 * `clientMessageId` into the transcript while the row is still pending in
 * `session_input_queue` — otherwise `hasPersisted` counts the waiting message
 * as `processed` after attempt 1.
 *
 * Controls prove direct chat sends, stopped turns, turns that already started
 * work, and `consumeOnClaim` rows still write their failed user row as before.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { createModelFallbackFailureError } from "../agents/model-fallback-failure.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { createGatewaySessionInputDeliveryService } from "../agents/session-input/gateway.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import { __clearAllowlistCache } from "../agents/tools/policy/allowlist.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { persistFailedUserTurn } from "../commands/agent/failed-turn-persistence.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../plugins/runtime/index.js";
import { persistChatRequestFailure } from "./chat-request-failure.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { createChatRunState } from "./server-chat.js";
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

const WORKER_CHAT_KEY = "agent:worker:chat:44444444-4444-4444-8444-444444444444";
const SUBAGENT_CHAT_KEY = "agent:worker:subagent:55555555-5555-4555-8555-555555555555";
const SENDER_CHAT_KEY = "agent:lead:chat:66666666-6666-4666-8666-666666666666";
const WORKER_SESSION_ID = "sid-worker-user-hold";
const SUBAGENT_SESSION_ID = "sid-subagent-user-hold";
const SENDER_SESSION_ID = "sid-sender-user-hold";
const CATALOG = [{ id: "gpt-5.4", name: "GPT-5.4", provider: "openai", contextWindow: 128_000 }];

type MockAgentCommandOpts = {
  runId?: string;
  sessionKey?: string;
  inputSystemEntry?: { type?: string; text?: string; data?: Record<string, unknown> };
};

let env: ReturnType<typeof createA2aTestEnvironment>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService> | undefined;
let store: ReturnType<typeof createSessionInputQueueStore> | undefined;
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
    ? "SELECT delivery_id, session_key, idempotency_key, attempts, available_at, cooldown_until, delivery_issue, last_error FROM session_input_queue WHERE session_key = ?"
    : "SELECT delivery_id, session_key, idempotency_key, attempts, available_at, cooldown_until, delivery_issue, last_error FROM session_input_queue";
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

async function stepDrain(maxRounds = 10) {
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
  env = createA2aTestEnvironment("user-retry-hold-");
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
});

afterEach(() => {
  clearGatewaySessionInputRuntime();
  service?.stop();
  service = undefined;
  store = undefined;
  setFallbackGatewayContextResolver(() => undefined);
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

describe("queued user messages are not counted as processed on pre-start error", () => {
  it("retries an embedded teammate message instead of stamping a failed user row on attempt 1", async () => {
    const workerTranscript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
    await seedChat(SENDER_CHAT_KEY, SENDER_SESSION_ID, "lead");

    let calls = 0;
    state.agentCommand.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("transient provider error before start");
      }
      return { payloads: [{ text: "Handled on attempt 2." }] };
    });

    if (!service) {
      throw new Error("service not initialized");
    }
    await service.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: "embedded-teammate-1",
      input: {
        kind: "user",
        text: "Please check the staging report.",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: SENDER_CHAT_KEY,
          sourceTool: "teammate_send",
        },
        teamChat: {
          record: {
            threadId: "thread-user-hold",
            replyId: "reply-user-hold-1",
            deliveryMode: "wake",
            direction: "incoming",
            fromAgentId: "lead",
            fromSessionKey: SENDER_CHAT_KEY,
            toAgentId: "worker",
            toSessionKey: WORKER_CHAT_KEY,
            headline: "Check staging report",
          },
        },
      },
    });

    await stepDrain();

    expect(calls).toBe(2);
    expect(readReceipt(WORKER_CHAT_KEY, "embedded-teammate-1")?.outcome).toBe("processed");
    expect(hasPersistedUserRow(workerTranscript, "embedded-teammate-1")).toBe(false);
  });

  it("holds a permanently failing embedded composer message in the composer queue, and Try again succeeds", async () => {
    const workerTranscript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");

    let calls = 0;
    state.agentCommand.mockImplementation(async () => {
      calls += 1;
      if (calls <= 3) {
        throw new Error("provider down");
      }
      return { payloads: [{ text: "Sent on Try again." }] };
    });

    if (!service) {
      throw new Error("service not initialized");
    }
    service.enqueueComposerMessage({
      delivery: {
        sessionKey: WORKER_CHAT_KEY,
        idempotencyKey: "composer-embedded-hold-1",
        steerMode: "defer",
        input: {
          kind: "user",
          text: "Ship the hotfix now.",
          displayText: "Ship the hotfix now.",
        },
      },
      steerMode: "defer",
      displayText: "Ship the hotfix now.",
    });

    await stepDrain();

    // After 3 attempts it stays held in the composer queue (NOT counted processed on attempt 1!).
    expect(calls).toBe(3);
    const heldRows = readQueueRows(WORKER_CHAT_KEY);
    expect(heldRows).toHaveLength(1);
    expect(heldRows[0]?.delivery_issue).toBeTruthy();
    expect(hasPersistedUserRow(workerTranscript, "composer-embedded-hold-1")).toBe(false);

    // Person clicks "Try again" 20s later (inside dedupe TTL) -> runs for real and succeeds.
    fakeNow += 20_000;
    service.resumeComposerQueue({ sessionKey: WORKER_CHAT_KEY });
    await stepDrain();

    expect(calls).toBe(4);
    expect(readQueueRows(WORKER_CHAT_KEY)).toHaveLength(0);
    expect(readReceipt(WORKER_CHAT_KEY, "composer-embedded-hold-1")?.outcome).toBe("processed");
  });

  it("waits out a cooldown reset on an embedded teammate message instead of counting it done on attempt 1", async () => {
    await seedChat(SUBAGENT_CHAT_KEY, SUBAGENT_SESSION_ID, "worker");
    await seedChat(SENDER_CHAT_KEY, SENDER_SESSION_ID, "lead");

    let calls = 0;
    state.agentCommand.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        throw makeRateLimitError({ retryAfterMs: 2 * 60_000 });
      }
      return { payloads: [{ text: "Answered after reset." }] };
    });

    if (!service) {
      throw new Error("service not initialized");
    }
    await service.deliver({
      sessionKey: SUBAGENT_CHAT_KEY,
      idempotencyKey: "embedded-cooldown-1",
      input: {
        kind: "user",
        text: "Run the checks when quota resets.",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: SENDER_CHAT_KEY,
          sourceTool: "teammate_send",
        },
      },
    });

    service.start();
    await service.drainNow();
    await service.waitForIdle();

    const parked = readQueueRows(SUBAGENT_CHAT_KEY);
    expect(parked).toHaveLength(1);
    expect(Number(parked[0]?.cooldown_until ?? 0)).toBeGreaterThan(fakeNow + 60_000);
    expect(calls).toBe(1);

    fakeNow = Number(parked[0]?.available_at) + 100;
    await service.drainNow();
    await service.waitForIdle();

    expect(calls).toBe(2);
    expect(readReceipt(SUBAGENT_CHAT_KEY, "embedded-cooldown-1")?.outcome).toBe("processed");
  });

  it("still stops partway without retrying when an embedded user turn fails AFTER a tool call", async () => {
    await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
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
        emitAgentEvent({ runId: opts.runId, stream: "tool", data: { phase: "start", name: "exec" } });
      }
      throw new Error("failed after running tool");
    });

    if (!service) {
      throw new Error("service not initialized");
    }
    await service.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: "embedded-partway-tool-1",
      input: {
        kind: "user",
        text: "Run the cleanup script.",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: SENDER_CHAT_KEY,
          sourceTool: "teammate_send",
        },
        teamChat: {
          record: {
            threadId: "thread-partway",
            replyId: "reply-partway-1",
            deliveryMode: "wake",
            direction: "incoming",
            fromAgentId: "lead",
            fromSessionKey: SENDER_CHAT_KEY,
            toAgentId: "worker",
            toSessionKey: WORKER_CHAT_KEY,
            headline: "Run cleanup",
          },
        },
      },
    });

    await stepDrain();

    expect(workerCalls).toBe(1);
    expect(readReceipt(WORKER_CHAT_KEY, "embedded-partway-tool-1")?.outcome).toBe("dropped");
    expect(senderCalls).toHaveLength(1);
    expect(senderCalls[0]?.inputSystemEntry?.data).toMatchObject({ stoppedPartway: "tool" });
  });

  it("direct live chat sends (not sessionInputDispatch) still persist their failed user row immediately", async () => {
    const workerTranscript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
    state.agentCommand.mockRejectedValueOnce(new Error("direct failure"));

    await agentHandlers.agent({
      req: { id: "req-direct-fail", type: "req", method: "agent", params: {} },
      params: {
        sessionKey: WORKER_CHAT_KEY,
        message: "Direct chat message.",
        idempotencyKey: "direct-fail-1",
      },
      client: backendClient(),
      isWebchatConnect: () => false,
      respond: () => undefined,
      context: gatewayContext,
    });
    await waitForAgentRun("direct-fail-1", 2_000);

    const persistedDirect = readTranscriptEntries(workerTranscript).some((entry) => {
      const msg = entry.message as { role?: string; idempotencyKey?: string } | undefined;
      return entry.type === "message" && msg?.role === "user" && msg.idempotencyKey === "direct-fail-1";
    });
    expect(persistedDirect).toBe(true);
  });

  it("persistFailedUserTurn holds only retryable pending session-input rows and writes controls as before", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
    if (!service) {
      throw new Error("service not initialized");
    }
    await service.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: "pending-row-1",
      input: { kind: "user", text: "Queued text" },
    });

    // Pending queued row with nothing started -> held by queue (no transcript write).
    const held = await persistFailedUserTurn({
      sessionFile: transcriptPath,
      sessionId: WORKER_SESSION_ID,
      sessionKey: WORKER_CHAT_KEY,
      sessionAgentId: "worker",
      message: "Queued text",
      clientMessageId: "pending-row-1",
      idempotencyKey: "run-held-1",
      sessionInputDispatch: true,
      stopped: false,
      workStarted: false,
    });
    expect(held).toEqual({ alreadyPersisted: false, heldByQueue: true });
    expect(hasPersistedUserRow(transcriptPath, "pending-row-1")).toBe(false);

    // Control 1: stopped === true -> writes user row.
    const stoppedWrite = await persistFailedUserTurn({
      sessionFile: transcriptPath,
      sessionId: WORKER_SESSION_ID,
      sessionKey: WORKER_CHAT_KEY,
      sessionAgentId: "worker",
      message: "Queued text",
      clientMessageId: "pending-row-1",
      idempotencyKey: "run-stopped-1",
      sessionInputDispatch: true,
      stopped: true,
      workStarted: false,
    });
    expect(stoppedWrite.heldByQueue).toBeUndefined();
    expect(hasPersistedUserRow(transcriptPath, "pending-row-1")).toBe(true);

    // Control 2: workStarted === true -> writes user row.
    await service.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: "pending-row-2",
      input: { kind: "user", text: "Queued text 2" },
    });
    const startedWrite = await persistFailedUserTurn({
      sessionFile: transcriptPath,
      sessionId: WORKER_SESSION_ID,
      sessionKey: WORKER_CHAT_KEY,
      sessionAgentId: "worker",
      message: "Queued text 2",
      clientMessageId: "pending-row-2",
      idempotencyKey: "run-started-1",
      sessionInputDispatch: true,
      stopped: false,
      workStarted: true,
    });
    expect(startedWrite.heldByQueue).toBeUndefined();
    expect(hasPersistedUserRow(transcriptPath, "pending-row-2")).toBe(true);
  });

  it("persistChatRequestFailure skips only the user row while still recording the system error entry for queued turns", async () => {
    const transcriptPath = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
    if (!service) {
      throw new Error("service not initialized");
    }
    await service.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: "h4-pending-user",
      input: { kind: "user", text: "Queued message text" },
    });

    const userRes = persistChatRequestFailure({
      sessionKey: WORKER_CHAT_KEY,
      message: "Queued message text",
      idempotencyKey: "h4-run-user",
      clientMessageId: "h4-pending-user",
      sessionInputDispatch: true,
      workStarted: false,
      rawError: "provider temporarily unavailable",
    });
    expect(userRes).toMatchObject({ ok: true, recorded: true });
    // User row stayed out of the transcript so hasPersisted remains false...
    expect(hasPersistedUserRow(transcriptPath, "h4-pending-user")).toBe(false);
    // ...while the classified system error entry was STILL written!
    const hasUserSystemError = readTranscriptEntries(transcriptPath).some((entry) => {
      const msg = entry.message as { idempotencyKey?: string } | undefined;
      return entry.type === "message" && msg?.idempotencyKey === "h4-run-user:system-error";
    });
    expect(hasUserSystemError).toBe(true);

    // Queued system turn also keeps its classified system error entry while pending.
    await service.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: "h4-pending-system",
      input: { kind: "system", type: "timer-callback", text: "Timer fired" },
    });
    const sysRes = persistChatRequestFailure({
      sessionKey: WORKER_CHAT_KEY,
      message: "Timer fired",
      systemEntry: { type: "timer-callback", text: "Timer fired" },
      idempotencyKey: "h4-run-system",
      clientMessageId: "h4-pending-system",
      sessionInputDispatch: true,
      workStarted: false,
      rawError: "provider temporarily unavailable",
    });
    expect(sysRes).toMatchObject({ ok: true, recorded: true });
    const hasSysSystemError = readTranscriptEntries(transcriptPath).some((entry) => {
      const msg = entry.message as { idempotencyKey?: string } | undefined;
      return entry.type === "message" && msg?.idempotencyKey === "h4-run-system:system-error";
    });
    expect(hasSysSystemError).toBe(true);
  });
});

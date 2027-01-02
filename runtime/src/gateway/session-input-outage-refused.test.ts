import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { createModelFallbackFailureError } from "../agents/model-fallback-failure.js";
import type { FailoverReason } from "../agents/pi-embedded-helpers.js";
import { prepareGuardedFallbackContinuation } from "../agents/pi-embedded-runner/run/fallback-continuation.js";
import { resetFallbackEntryLedgerForTest } from "../agents/pi-embedded-runner/run/fallback-entry-ledger.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import { createGatewaySessionInputDeliveryService } from "../agents/session-input/gateway.js";
import {
  OUTAGE_RETRY_WINDOW_MS,
  reclaimRefused,
  tryTailTruncateRefusedTurn,
} from "../agents/session-input/outage-retry.js";
import { createSessionInputQueueStore, readSessionCooldownWait } from "../agents/session-input/store.js";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import { __clearAllowlistCache } from "../agents/tools/policy/allowlist.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import {
  isAgentRunWorkWatched,
  noteAgentRunRefusedBeforeWork,
  noteAgentRunWorkStarted,
  resetAgentRunWorkListenersForTest,
} from "../infra/agent-run-work.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../plugins/runtime/index.js";
import { extractAttachmentManifestFromText } from "../sessions/chat-attachment-manifest-codec.js";
import { readClientMessageId } from "../sessions/client-message-id.js";
import { isTypedSystemEntry, readSystemEntryType } from "../sessions/system-entry-reader.js";
import { INBOUND_CONTEXT_CUSTOM_TYPE } from "../sessions/transcript-records.js";
import { persistChatRequestFailureInSessionLane } from "./chat-request-failure.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { createChatRunState } from "./server-chat.js";
import { agentHandlers } from "./server-methods/agent.js";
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

const WORKER_CHAT_KEY = "agent:worker:chat:44444444-4444-4444-8444-444444444444";
const SENDER_CHAT_KEY = "agent:lead:chat:55555555-5555-4555-8555-555555555555";
const WORKER_SESSION_ID = "sid-worker-outage-refused";
const SENDER_SESSION_ID = "sid-sender-outage-refused";
const CATALOG = [{ id: "gpt-5.4", name: "GPT-5.4", provider: "openai", contextWindow: 128_000 }];

type MockCommandOpts = {
  runId?: string;
  sessionKey?: string;
  clientMessageId?: string;
  sessionInputDispatch?: boolean;
};

let env: ReturnType<typeof createA2aTestEnvironment>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService> | undefined;
let store: ReturnType<typeof createSessionInputQueueStore> | undefined;
let gatewayContext: GatewayRequestContext;
let fakeNow = 1_700_000_000_000;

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

async function seedChat(sessionKey: string, sessionId: string, agentId: string): Promise<string> {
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

function ensureTranscriptHeader(transcriptPath: string) {
  if (!fs.existsSync(transcriptPath) || fs.statSync(transcriptPath).size === 0) {
    const header = {
      type: "session",
      version: CURRENT_SESSION_VERSION,
      id: WORKER_SESSION_ID,
      timestamp: "2026-01-01T00:00:00.000Z",
    };
    fs.writeFileSync(transcriptPath, `${JSON.stringify(header)}\n`, "utf8");
  }
}

function appendEntries(transcriptPath: string, entries: Array<Record<string, unknown>>) {
  ensureTranscriptHeader(transcriptPath);
  for (const entry of entries) {
    fs.appendFileSync(transcriptPath, `${JSON.stringify(entry)}\n`, "utf8");
  }
}

function readTranscriptRecords(transcriptPath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(transcriptPath)) {
    return [];
  }
  return fs
    .readFileSync(transcriptPath, "utf8")
    .split(/\r?\n/u)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function readReceipt(sessionKey: string, idempotencyKey: string) {
  return getPlayerOneDb()
    .prepare("SELECT outcome FROM session_input_receipts WHERE session_key = ? AND idempotency_key = ?")
    .get(sessionKey, idempotencyKey) as { outcome?: string } | undefined;
}

function readQueueRows(sessionKey: string) {
  return getPlayerOneDb()
    .prepare(
      "SELECT delivery_id, idempotency_key, available_at, cooldown_until, attempts FROM session_input_queue WHERE session_key = ?",
    )
    .all(sessionKey) as Array<{
    delivery_id: string;
    idempotency_key: string;
    available_at: number;
    cooldown_until: number | null;
    attempts: number;
  }>;
}

async function drainRounds(sessionKey: string, maxRounds: number) {
  service?.start();
  for (let round = 0; round < maxRounds; round += 1) {
    await service?.drainNow();
    await service?.waitForIdle();
    const rows = readQueueRows(sessionKey);
    if (rows.length === 0) {
      return;
    }
    const earliest = Math.min(...rows.map((r) => Number(r.available_at ?? fakeNow)));
    fakeNow = Math.min(
      earliest > fakeNow ? earliest + 10 : fakeNow + 6_000,
      1_700_000_000_000 + OUTAGE_RETRY_WINDOW_MS - 60_000,
    );
    if (earliest > fakeNow) {
      getPlayerOneDb()
        .prepare("UPDATE session_input_queue SET available_at = ? WHERE session_key = ?")
        .run(fakeNow - 1, sessionKey);
    }
  }
}

beforeEach(() => {
  fakeNow = 1_700_000_000_000;
  state.agentCommand.mockReset();
  resetAgentRunWorkListenersForTest();
  resetFallbackEntryLedgerForTest();
  env = createA2aTestEnvironment("outage-refused-e2e-");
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
    retryDelayMs: () => 1_000,
    pollIntervalMs: 60_000,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    prepareAttachments: async ({ message }) => ({ agentId: "worker", message, attachments: [] }),
    subagent: {
      waitForRun: async ({ runId, timeoutMs }) => await waitForAgentRun(runId, timeoutMs ?? 5_000),
    },
    runFromStoredAuthority: runGatewaySubagentFromSessionInput,
  });
  setGatewaySessionInputRuntime(createGatewayBoundSessionInputRuntime(service));
});

afterEach(() => {
  resetAgentRunWorkListenersForTest();
  resetFallbackEntryLedgerForTest();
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

describe("session-input outage retry with tail truncation through the gateway agent method", () => {
  it("survives 20 refused tries (1-model and 2-model 503/403/429), then answers once with one user row and zero failed rows", async () => {
    const transcript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
    const key = "queued-20-refusals";
    let tries = 0;
    let answers = 0;

    state.agentCommand.mockImplementation(async (opts: MockCommandOpts) => {
      tries += 1;
      const runId = opts.runId!;
      appendEntries(transcript, [
        {
          type: "custom_message",
          id: `ctx-${tries}`,
          parentId: null,
          customType: INBOUND_CONTEXT_CUSTOM_TYPE,
          content: "request context",
          display: false,
          details: { source: "request_context" },
        },
        {
          type: "message",
          id: `u-${tries}`,
          parentId: `ctx-${tries}`,
          message: { role: "user", content: "Please report status.", idempotencyKey: key },
        },
      ]);

      if (tries <= 20) {
        const mode = tries % 3;
        const reason = mode === 1 ? "timeout" : mode === 2 ? "auth_permanent" : "rate_limit";
        const errorText =
          mode === 1 ? "503 Service Unavailable" : mode === 2 ? "403 Plan does not support model" : "429 Rate limit";
        // Simulate 1-model on odd tries and 2-model on even tries.
        appendEntries(transcript, [
          {
            type: "message",
            id: `fail-${tries}-1`,
            parentId: `u-${tries}`,
            message: { role: "assistant", content: [], stopReason: "error", errorMessage: errorText },
          },
          ...(tries % 2 === 0
            ? [
                {
                  type: "message",
                  id: `fail-${tries}-2`,
                  parentId: `fail-${tries}-1`,
                  message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429 Plan limit" },
                },
              ]
            : []),
        ]);
        expect(tryTailTruncateRefusedTurn(transcript, key, runId)).toBe(true);
        noteAgentRunRefusedBeforeWork(runId, reason, true);
        emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "error", error: errorText } });
        // Simulate 1-model raw promptError throw on try 3, 2-model throws on even tries, and 1-model resolved errors on other odd tries.
        if (tries === 3) {
          throw new Error("429 Rate limit");
        }
        if (tries % 2 === 0) {
          throw createModelFallbackFailureError({
            message: "All models failed (2)",
            attempts: [
              { provider: "openai", model: "gpt-5.4", error: errorText, reason, dispatched: true },
              { provider: "anthropic", model: "claude-opus-4-6", error: "429", reason: "rate_limit", dispatched: true },
            ],
            availableProviderIds: ["openai", "anthropic"],
            fallbackConfigured: true,
            requestedRef: "openai/gpt-5.4",
          });
        }
        return { payloads: [], meta: { durationMs: 5 } };
      }

      answers += 1;
      appendEntries(transcript, [
        {
          type: "message",
          id: "a-final",
          parentId: `u-${tries}`,
          message: { role: "assistant", content: [{ type: "text", text: "Status is green." }], stopReason: "stop" },
        },
      ]);
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
      return { payloads: [{ text: "Status is green." }], meta: { durationMs: 5 } };
    });

    await service!.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: key,
      input: {
        kind: "user",
        text: "Please report status.",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
      },
    });

    await drainRounds(WORKER_CHAT_KEY, 25);

    expect(tries).toBe(21);
    expect(answers).toBe(1);
    expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("processed");

    const records = readTranscriptRecords(transcript);
    const userRows = records.filter(
      (r) => (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === key,
    );
    const failedAssistantRows = records.filter(
      (r) => (r.message as { stopReason?: string } | undefined)?.stopReason === "error",
    );
    const systemErrorCards = records.filter((r) =>
      String((r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey ?? "").includes("system-error"),
    );
    const requestContextRows = records.filter((r) => r.customType === INBOUND_CONTEXT_CUSTOM_TYPE);
    expect(userRows).toHaveLength(1);
    expect(failedAssistantRows).toEqual([]);
    expect(systemErrorCards).toEqual([]);
    expect(requestContextRows).toHaveLength(1);
  });

  it("does not cut when another message entered after it, and settles without replay after a crash before the cut", async () => {
    const transcript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");

    // 1. Another message enters after the queued message before truncation -> file untouched, settles as processed.
    const keyFollowed = "queued-followed-by-another";
    let followedCalls = 0;
    state.agentCommand.mockImplementationOnce(async (opts: MockCommandOpts) => {
      followedCalls += 1;
      appendEntries(transcript, [
        {
          type: "message",
          id: "u-first",
          parentId: null,
          message: { role: "user", content: "First ask", idempotencyKey: keyFollowed },
        },
        {
          type: "message",
          id: "u-other",
          parentId: "u-first",
          message: { role: "user", content: "Other sender entered", idempotencyKey: "msg-other" },
        },
      ]);
      expect(tryTailTruncateRefusedTurn(transcript, keyFollowed, opts.runId!)).toBe(false);
      emitAgentEvent({
        runId: opts.runId!,
        stream: "lifecycle",
        data: { phase: "error", error: "503 Service Unavailable" },
      });
      return { payloads: [{ text: "503 Service Unavailable", isError: true }], meta: { durationMs: 5 } };
    });

    await service!.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: keyFollowed,
      input: {
        kind: "user",
        text: "First ask",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
      },
    });
    await drainRounds(WORKER_CHAT_KEY, 5);
    expect(followedCalls).toBe(1);
    expect(readReceipt(WORKER_CHAT_KEY, keyFollowed)?.outcome).toBe("processed");
    const idsAfterFollowed = readTranscriptRecords(transcript).map((r) => r.id);
    expect(idsAfterFollowed).toContain("u-first");
    expect(idsAfterFollowed).toContain("u-other");

    // 2. Crash before the cut: row stays persisted in transcript -> hasPersisted settles as processed without replay!
    const keyCrash = "queued-crash-before-cut";
    let crashCalls = 0;
    state.agentCommand.mockImplementationOnce(async (opts: MockCommandOpts) => {
      crashCalls += 1;
      appendEntries(transcript, [
        {
          type: "message",
          id: "u-crash",
          parentId: "u-other",
          message: { role: "user", content: "Written before crash", idempotencyKey: keyCrash },
        },
      ]);
      // Crash happens before tryTailTruncateRefusedTurn runs.
      emitAgentEvent({ runId: opts.runId!, stream: "lifecycle", data: { phase: "error", error: "process crashed" } });
      throw new Error("process crashed");
    });

    await service!.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: keyCrash,
      input: {
        kind: "user",
        text: "Written before crash",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
      },
    });
    await drainRounds(WORKER_CHAT_KEY, 5);
    expect(crashCalls).toBe(1);
    expect(readReceipt(WORKER_CHAT_KEY, keyCrash)?.outcome).toBe("processed");
  });

  it("never repeats partway work, tells teammate sender once on 24h give-up, and keeps plain direct RPC unchanged", async () => {
    const workerTranscript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
    await seedChat(SENDER_CHAT_KEY, SENDER_SESSION_ID, "lead");

    // 1. Partway tool work is never retried.
    const keyPartway = "queued-partway";
    let partwayCalls = 0;
    state.agentCommand.mockImplementationOnce(async (opts: MockCommandOpts) => {
      partwayCalls += 1;
      appendEntries(workerTranscript, [
        {
          type: "message",
          id: "e-part",
          parentId: null,
          message: { role: "user", content: "Run migration", idempotencyKey: keyPartway },
        },
      ]);
      noteAgentRunWorkStarted(opts.runId, "tool");
      emitAgentEvent({ runId: opts.runId!, stream: "lifecycle", data: { phase: "error", error: "503 mid-tool" } });
      return { payloads: [{ text: "503 mid-tool", isError: true }], meta: { durationMs: 5 } };
    });
    await service!.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: keyPartway,
      input: {
        kind: "user",
        text: "Run migration",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
      },
    });
    await drainRounds(WORKER_CHAT_KEY, 5);
    expect(partwayCalls).toBe(1);
    expect(readReceipt(WORKER_CHAT_KEY, keyPartway)?.outcome).toBe("dropped");

    // 2. Teammate message waits out outage with 0 premature notices, then tells sender once when 24h expires.
    const keyTeam = "queued-teammate-24h";
    let senderNotices = 0;
    state.agentCommand.mockImplementation(async (opts: MockCommandOpts) => {
      if (opts.sessionKey === SENDER_CHAT_KEY) {
        senderNotices += 1;
        emitAgentEvent({ runId: opts.runId!, stream: "lifecycle", data: { phase: "end" } });
        return { payloads: [{ text: "Noted." }], meta: { durationMs: 5 } };
      }
      const prevId = readTranscriptRecords(workerTranscript).at(-1)?.id;
      appendEntries(workerTranscript, [
        {
          type: "message",
          id: "e-team",
          parentId: typeof prevId === "string" ? prevId : null,
          message: { role: "user", content: "Please check logs.", idempotencyKey: keyTeam },
        },
      ]);
      expect(tryTailTruncateRefusedTurn(workerTranscript, keyTeam, opts.runId!)).toBe(true);
      noteAgentRunRefusedBeforeWork(opts.runId, "overloaded", true);
      emitAgentEvent({ runId: opts.runId!, stream: "lifecycle", data: { phase: "error", error: "529 Overloaded" } });
      return { payloads: [], meta: { durationMs: 5 } };
    });
    await service!.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: keyTeam,
      input: {
        kind: "user",
        text: "Please check logs.",
        inputProvenance: { kind: "inter_session", sourceSessionKey: SENDER_CHAT_KEY, sourceTool: "teammate_send" },
        teamChat: {
          record: {
            threadId: "thread-outage-24h",
            replyId: "reply-outage-24h",
            deliveryMode: "wake",
            direction: "incoming",
            fromAgentId: "lead",
            fromSessionKey: SENDER_CHAT_KEY,
            toAgentId: "worker",
            toSessionKey: WORKER_CHAT_KEY,
            headline: "Check logs",
          },
        },
      },
    });
    service!.start();
    await service!.drainNow();
    await service!.waitForIdle();
    expect(senderNotices).toBe(0);
    expect(readSessionCooldownWait(getPlayerOneDb(), WORKER_CHAT_KEY, fakeNow)?.outage).toBe(true);

    fakeNow += OUTAGE_RETRY_WINDOW_MS + 60_000;
    await service!.drainNow();
    await service!.waitForIdle();
    fakeNow += 30_000;
    await service!.drainNow();
    await service!.waitForIdle();
    await service!.drainNow();
    await service!.waitForIdle();
    expect(readReceipt(WORKER_CHAT_KEY, keyTeam)?.outcome).toBe("dropped");
    expect(senderNotices).toBe(1);
    const teamRecords = readTranscriptRecords(workerTranscript);
    const teamUserRows = teamRecords.filter(
      (r) => (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === keyTeam,
    );
    const teamCards = teamRecords.filter(
      (r) => (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === `${keyTeam}:system-error`,
    );
    expect(teamUserRows).toHaveLength(1);
    expect((teamUserRows[0]?.message as { teamChat?: { threadId?: string } } | undefined)?.teamChat?.threadId).toBe(
      "thread-outage-24h",
    );
    expect(teamCards).toHaveLength(1);

    // 3. Plain direct RPC call (not queued): isAgentRunWorkWatched is false and dedupe keeps cached failure unchanged.
    let directCalls = 0;
    let watchedDuringDirect = true;
    state.agentCommand.mockImplementation(async (opts: MockCommandOpts) => {
      directCalls += 1;
      watchedDuringDirect = isAgentRunWorkWatched(opts.runId);
      throw new Error("503 Service Unavailable");
    });
    const invokeDirect = async () => {
      const responses: Array<{ ok: boolean; payload?: unknown }> = [];
      await agentHandlers.agent({
        req: { id: "req-direct", type: "req", method: "agent", params: {} },
        params: {
          message: "plain idle message",
          sessionKey: WORKER_CHAT_KEY,
          idempotencyKey: "direct-idle-1",
        },
        client: backendClient(),
        isWebchatConnect: () => false,
        respond: (ok, payload) => {
          responses.push({ ok, payload });
        },
        context: gatewayContext,
      });
      return responses;
    };
    await invokeDirect();
    await waitForAgentRun("direct-idle-1", 2_000);
    expect(watchedDuringDirect).toBe(false);
    expect(directCalls).toBe(1);
    const second = await invokeDirect();
    expect(directCalls).toBe(1);
    expect(second.some((r) => r.ok === false)).toBe(true);
  });

  it("preserves a voice recording refused with model_unavailable_on_account once with its card and openable file", async () => {
    const transcript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
    const audioDir = path.join(env.directory, "uploads");
    fs.mkdirSync(audioDir, { recursive: true });
    const audioFile = path.join(audioDir, "voice-note.webm");
    fs.writeFileSync(audioFile, "WEBM-AUDIO-BYTES", "utf8");

    const key = "voice-recording-unavail";
    let tries = 0;
    state.agentCommand.mockImplementation(async (opts: MockCommandOpts) => {
      tries += 1;
      appendEntries(transcript, [
        {
          type: "message",
          id: `u-voice-${tries}`,
          parentId: null,
          message: { role: "user", content: "Check this voice memo", idempotencyKey: key },
        },
        {
          type: "message",
          id: `a-voice-${tries}`,
          parentId: `u-voice-${tries}`,
          message: {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "Model unavailable on account",
          },
        },
      ]);
      expect(tryTailTruncateRefusedTurn(transcript, key, opts.runId!)).toBe(true);
      noteAgentRunRefusedBeforeWork(opts.runId, "model_unavailable_on_account", true);
      emitAgentEvent({
        runId: opts.runId!,
        stream: "lifecycle",
        data: { phase: "error", error: "Model unavailable on account" },
      });
      throw createModelFallbackFailureError({
        message: "All models failed (1)",
        attempts: [
          {
            provider: "openai",
            model: "gpt-5.4",
            error: "Model unavailable on account",
            reason: "model_unavailable_on_account",
            dispatched: true,
          },
        ],
        availableProviderIds: ["openai"],
        fallbackConfigured: false,
        requestedRef: "openai/gpt-5.4",
      });
    });

    await service!.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: key,
      input: {
        kind: "user",
        text: "Check this voice memo",
        attachments: [
          {
            workspaceId: "ws-main",
            path: "uploads/voice-note.webm",
            fileName: "voice-note.webm",
            mimeType: "audio/webm",
            size: 16,
            origin: "voice-recorder",
          },
        ],
        inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
      },
    });

    await drainRounds(WORKER_CHAT_KEY, 6);
    expect(tries).toBe(3);
    expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("dropped");

    const records = readTranscriptRecords(transcript);
    const userRows = records.filter(
      (r) => (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === key,
    );
    const cards = records.filter(
      (r) => (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === `${key}:system-error`,
    );
    expect(userRows).toHaveLength(1);
    expect(cards).toHaveLength(1);
    const rawContent = (userRows[0]?.message as { content?: unknown } | undefined)?.content;
    const content = typeof rawContent === "string" ? rawContent : "";
    const manifest = extractAttachmentManifestFromText(content);
    expect(manifest.text).toContain("Check this voice memo");
    expect(manifest.attachments).toEqual([
      expect.objectContaining({
        workspaceId: "ws-main",
        path: "uploads/voice-note.webm",
        fileName: "voice-note.webm",
        origin: "voice-recorder",
      }),
    ]);
    // Workspace recording still opens cleanly from disk after failWorkspaceAttachmentPreparation ran.
    expect(fs.readFileSync(audioFile, "utf8")).toBe("WEBM-AUDIO-BYTES");
  });

  it("preserves a peer's message given up after the window once with a redacted card (no error detail leaked)", async () => {
    const transcript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
    const key = "peer-msg-24h";
    state.agentCommand.mockImplementation(async (opts: MockCommandOpts) => {
      appendEntries(transcript, [
        {
          type: "message",
          id: "u-peer",
          parentId: null,
          message: { role: "user", content: "Hello from peer Arc", idempotencyKey: key },
        },
      ]);
      expect(tryTailTruncateRefusedTurn(transcript, key, opts.runId!)).toBe(true);
      noteAgentRunRefusedBeforeWork(opts.runId, "auth_permanent", true);
      emitAgentEvent({
        runId: opts.runId!,
        stream: "lifecycle",
        data: { phase: "error", error: "403 Plan does not support model gpt-5.4 on account acme-prod" },
      });
      throw new Error("403 Plan does not support model gpt-5.4 on account acme-prod");
    });

    await service!.deliver({
      sessionKey: WORKER_CHAT_KEY,
      idempotencyKey: key,
      input: {
        kind: "user",
        text: "Hello from peer Arc",
        inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" },
      },
    });

    service!.start();
    await service!.drainNow();
    await service!.waitForIdle();
    fakeNow += OUTAGE_RETRY_WINDOW_MS + 60_000;
    await service!.drainNow();
    await service!.waitForIdle();
    fakeNow += 30_000;
    await service!.drainNow();
    await service!.waitForIdle();

    expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("dropped");
    const records = readTranscriptRecords(transcript);
    const userRows = records.filter(
      (r) => (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === key,
    );
    const cards = records.filter(
      (r) => (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === `${key}:system-error`,
    );
    expect(userRows).toHaveLength(1);
    expect(cards).toHaveLength(1);
    const cardJson = JSON.stringify(cards[0]);
    expect(cardJson).toContain(CONTACT_FAILURE_TEXT);
    expect(cardJson).not.toContain("acme-prod");
    expect(cardJson).not.toContain("gpt-5.4");
    expect(cardJson).not.toContain("403");
  });

  it("does not duplicate a message that was never cut and keeps held composer rows free of automatic-update notices", async () => {
    const transcript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");

    // 1. Message already in transcript (never cut): give-up / late write adds card once and never duplicates the user row.
    const uncutKey = "uncut-user-msg";
    appendEntries(transcript, [
      {
        type: "message",
        id: "u-uncut",
        parentId: null,
        message: { role: "user", content: "Already in chat", idempotencyKey: uncutKey },
      },
    ]);
    const first = await persistChatRequestFailureInSessionLane({
      sessionKey: WORKER_CHAT_KEY,
      message: "Already in chat",
      idempotencyKey: uncutKey,
      clientMessageId: uncutKey,
      rawError: "503 Service Unavailable",
    });
    const lateDuplicate = await persistChatRequestFailureInSessionLane({
      sessionKey: WORKER_CHAT_KEY,
      message: "Already in chat",
      idempotencyKey: uncutKey,
      clientMessageId: uncutKey,
      rawError: "503 Service Unavailable",
    });
    expect(first.ok).toBe(true);
    expect(lateDuplicate.ok).toBe(true);

    const records = readTranscriptRecords(transcript);
    expect(
      records.filter((r) => (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === uncutKey),
    ).toHaveLength(1);
    expect(
      records.filter(
        (r) => (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === `${uncutKey}:system-error`,
      ),
    ).toHaveLength(1);

    // 2. Pair 2: composer row held on cooldown failure gets NO "An automatic update could not be processed..." notice.
    const subagentKey = "agent:worker:subagent:cooldown-composer-test";
    const subLoaded = loadSessionEntry(subagentKey);
    await SessionStore.upsert(subLoaded.storePath, subLoaded.canonicalKey, {
      sessionId: "sid-subagent-cooldown-composer",
      updatedAt: fakeNow,
      playerOneSessionVersion: 1,
      spawnedBy: SENDER_CHAT_KEY,
    });
    const subAfter = loadSessionEntry(subagentKey);
    const subIdentity = resolveSessionGenerationIdentity({
      sessionKey: subAfter.canonicalKey,
      sessionId: "sid-subagent-cooldown-composer",
      agentId: "worker",
      storePath: subAfter.storePath,
      sessionFile: subAfter.entry?.sessionFile,
      playerOneSessionVersion: 1,
    });
    expect(ensureAndBindSessionGeneration(subIdentity, { requireCatalogueRow: false }).ok).toBe(true);
    const subTranscript = subIdentity.transcriptPath;

    const cooldownKey = "composer-cooldown-no-auto-notice";
    const enq = service!.enqueueComposerMessage({
      delivery: {
        sessionKey: subagentKey,
        idempotencyKey: cooldownKey,
        input: { kind: "user", text: "Owner message during cooldown" },
      },
      steerMode: "defer",
      composerAuthor: { ownerAuthority: true },
    });
    expect(enq.status).toBe("queued");

    state.agentCommand.mockImplementationOnce(async (opts: MockCommandOpts) => {
      const resetAt = fakeNow + 300_000;
      emitAgentEvent({
        runId: opts.runId!,
        stream: "lifecycle",
        data: { phase: "error", error: "429 Rate limit", cooldownResetAt: resetAt },
      });
      return { payloads: [], meta: { durationMs: 5 } };
    });

    service!.start();
    await service!.drainNow();
    await service!.waitForIdle();

    expect(service!.getComposerQueueSnapshot(subagentKey).items[0]?.state).toBe("failed");
    const afterComposer = readTranscriptRecords(subTranscript);
    expect(JSON.stringify(afterComposer)).not.toContain("An automatic update could not be processed");
  });

  it("drops only parked give-up rows on delete (keeping held Inbox replies intact) while still persisting a brand-new chat", async () => {
    // 1. Deleted chat with a parked give-up row AND a held Inbox reply: parked row drops, held Inbox reply stays, chat stays deleted after 5 min.
    const deletedKey = "agent:worker:chat:77777777-7777-4777-8777-777777777777";
    await seedChat(deletedKey, "sid-deleted-parked", "worker");
    const enq = store!.enqueue(
      {
        sessionKey: deletedKey,
        idempotencyKey: "parked-before-delete",
        input: { kind: "user", text: "Do not resurrect my deleted chat" },
      },
      { now: fakeNow },
    );
    expect(enq.status).toBe("queued");
    const [claimedFirst] = store!.claimReadyHeads({ owner: "w-del", now: fakeNow, leaseMs: 5_000, limit: 1 });
    expect(claimedFirst).toBeDefined();
    if (!claimedFirst) {
      throw new Error("expected claimed row");
    }
    expect(
      store!.holdInboxItem({
        deliveryId: claimedFirst.deliveryId,
        owner: "w-del",
        deliveryIssue: "temporary write failure",
        retryAt: fakeNow + 5 * 60_000,
        now: fakeNow,
      }),
    ).toBe(true);

    const inboxEnq = store!.enqueue(
      {
        sessionKey: deletedKey,
        idempotencyKey: "inbox-held-before-delete",
        input: {
          kind: "user",
          text: "Keep this held Inbox reply",
          inboxThread: { requestId: "req-inbox-keep", start: 0, end: 0 },
        },
      },
      { now: fakeNow + 1 },
    );
    expect(inboxEnq.status).toBe("queued");
    const [inboxFirst] = store!.claimReadyHeads({ owner: "w-del", now: fakeNow + 1, leaseMs: 5_000, limit: 1 });
    expect(inboxFirst).toBeDefined();
    if (!inboxFirst) {
      throw new Error("expected claimed inbox row");
    }
    expect(
      store!.holdInboxItem({
        deliveryId: inboxFirst.deliveryId,
        owner: "w-del",
        deliveryIssue: "inbox delivery failed",
        now: fakeNow + 1,
      }),
    ).toBe(true);

    let deleteOk = false;
    await sessionsHandlers["sessions.delete"]({
      req: {
        id: "req-del",
        type: "req",
        method: "sessions.delete",
        params: { key: deletedKey, deleteTranscript: true, internalDeleteKind: "ephemeral" },
      },
      params: { key: deletedKey, deleteTranscript: true, internalDeleteKind: "ephemeral" },
      client: { ...backendClient(), internal: { allowEphemeralSessionDelete: true } },
      isWebchatConnect: () => false,
      respond: (ok) => {
        deleteOk = ok;
      },
      context: gatewayContext,
    });
    expect(deleteOk).toBe(true);
    expect(readReceipt(deletedKey, "parked-before-delete")?.outcome).toBe("dropped");
    expect(readQueueRows(deletedKey).map((r) => r.idempotency_key)).toEqual(["inbox-held-before-delete"]);
    expect(loadSessionEntry(deletedKey).entry).toBeUndefined();

    // Advance past 5-minute retry window: deleted chat stays deleted, held Inbox reply still there.
    fakeNow += 10 * 60_000;
    service!.start();
    await service!.drainNow();
    await service!.waitForIdle();
    expect(loadSessionEntry(deletedKey).entry).toBeUndefined();
    expect(readQueueRows(deletedKey).map((r) => r.idempotency_key)).toEqual(["inbox-held-before-delete"]);

    // 2. Brand-new chat with no prior session entry still gets its message + card.
    const brandNewKey = "agent:worker:chat:88888888-8888-4888-8888-888888888888";
    expect(loadSessionEntry(brandNewKey).entry).toBeUndefined();
    const created = await persistChatRequestFailureInSessionLane({
      sessionKey: brandNewKey,
      message: "First message on brand-new chat",
      idempotencyKey: "brand-new-msg",
      clientMessageId: "brand-new-msg",
      rawError: "503 Service Unavailable",
      redactForNonOwner: true,
    });
    expect(created.ok).toBe(true);
    const loadedNew = loadSessionEntry(brandNewKey);
    expect(loadedNew.entry?.sessionId).toBeTruthy();
    const newIdentity = resolveSessionGenerationIdentity({
      sessionKey: loadedNew.canonicalKey,
      sessionId: loadedNew.entry!.sessionId,
      agentId: "worker",
      storePath: loadedNew.storePath,
      sessionFile: loadedNew.entry?.sessionFile,
      playerOneSessionVersion: loadedNew.entry?.playerOneSessionVersion,
    });
    const newRecords = readTranscriptRecords(newIdentity.transcriptPath);
    expect(
      newRecords.filter(
        (r) => (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === "brand-new-msg",
      ),
    ).toHaveLength(1);
    expect(
      newRecords.filter(
        (r) => (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === "brand-new-msg:system-error",
      ),
    ).toHaveLength(1);
  });

  it("keeps NOT_SENT words intact in a sandboxed/non-owner chat unless redactForNonOwner is explicitly set", async () => {
    const sandboxedKey = "agent:worker:chat:66666666-6666-4666-8666-666666666666";
    const loaded = loadSessionEntry(sandboxedKey);
    await SessionStore.upsert(loaded.storePath, loaded.canonicalKey, {
      sessionId: "sid-sandboxed-not-sent",
      updatedAt: fakeNow,
      playerOneSessionVersion: 1,
      startedBy: "software:sandbox-caller",
    });
    const after = loadSessionEntry(sandboxedKey);
    const identity = resolveSessionGenerationIdentity({
      sessionKey: after.canonicalKey,
      sessionId: "sid-sandboxed-not-sent",
      agentId: "worker",
      storePath: after.storePath,
      sessionFile: after.entry?.sessionFile,
      playerOneSessionVersion: 1,
    });
    expect(ensureAndBindSessionGeneration(identity, { requireCatalogueRow: false }).ok).toBe(true);
    const transcript = identity.transcriptPath;

    const notSent = "This message could not be sent.";
    const plain = await persistChatRequestFailureInSessionLane({
      sessionKey: sandboxedKey,
      message: "waiting prompt",
      idempotencyKey: "not-sent-sandboxed-1",
      rawError: notSent,
    });
    expect(plain.ok).toBe(true);

    const redacted = await persistChatRequestFailureInSessionLane({
      sessionKey: sandboxedKey,
      message: "queued give-up prompt",
      idempotencyKey: "giveup-sandboxed-2",
      rawError: "403 Plan does not support model gpt-5.4",
      redactForNonOwner: true,
    });
    expect(redacted.ok).toBe(true);

    const records = readTranscriptRecords(transcript);
    const notSentCard = records.find(
      (r) =>
        (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === "not-sent-sandboxed-1:system-error",
    );
    const redactedCard = records.find(
      (r) =>
        (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === "giveup-sandboxed-2:system-error",
    );
    expect(JSON.stringify(notSentCard)).toContain(notSent);
    expect(JSON.stringify(notSentCard)).not.toContain(CONTACT_FAILURE_TEXT);
    expect(JSON.stringify(redactedCard)).toContain(CONTACT_FAILURE_TEXT);
    expect(JSON.stringify(redactedCard)).not.toContain("gpt-5.4");
  });

  it("drops at once (without parking) when failure-notice persistence permanently refuses an unavailable chat or unknown/Engram agent", async () => {
    const missingAcp = await persistChatRequestFailureInSessionLane({
      sessionKey: "agent:worker:acp:99999999-9999-4999-8999-999999999999",
      message: "hello gone acp",
      idempotencyKey: "perm-acp-1",
      rawError: "session missing",
    });
    expect(missingAcp.ok).toBe(false);
    expect(missingAcp.permanent).toBe(true);

    const unknownAgent = await persistChatRequestFailureInSessionLane({
      sessionKey: "agent:ghost-agent:chat:99999999-9999-4999-8999-999999999998",
      message: "hello ghost",
      idempotencyKey: "perm-ghost-1",
      rawError: "agent missing",
    });
    expect(unknownAgent.ok).toBe(false);
    expect(unknownAgent.permanent).toBe(true);

    const engramTarget = await persistChatRequestFailureInSessionLane({
      sessionKey: "agent:engram:sleep:mem:1",
      message: "hello engram",
      idempotencyKey: "perm-engram-1",
      rawError: "engram error",
    });
    expect(engramTarget.ok).toBe(false);
    expect(engramTarget.permanent).toBe(true);

    // End-to-end through the queue: permanent refusal drops at once (no parked row), tells sender once, and cleans up attachment preparation.
    await seedChat(SENDER_CHAT_KEY, SENDER_SESSION_ID, "lead");
    const failedPrepDeliveries: string[] = [];
    let senderNotices = 0;
    state.agentCommand.mockImplementation(async (opts: MockCommandOpts) => {
      if (opts.sessionKey === SENDER_CHAT_KEY) {
        senderNotices += 1;
        emitAgentEvent({ runId: opts.runId!, stream: "lifecycle", data: { phase: "end" } });
        return { payloads: [{ text: "Noted." }], meta: { durationMs: 5 } };
      }
      throw new Error("should not dispatch unknown agent");
    });

    const permService = createGatewaySessionInputDeliveryService({
      store: store!,
      now: () => fakeNow,
      processStartedAt: fakeNow - 60_000,
      maxAttempts: 1,
      retryDelayMs: () => 1_000,
      pollIntervalMs: 60_000,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      prepareAttachments: async ({ message }) => ({ agentId: "worker", message, attachments: [] }),
      failAttachmentPreparation: async ({ deliveryId }) => {
        failedPrepDeliveries.push(deliveryId);
      },
      subagent: {
        waitForRun: async ({ runId, timeoutMs }) => await waitForAgentRun(runId, timeoutMs ?? 5_000),
      },
      runFromStoredAuthority: runGatewaySubagentFromSessionInput,
    });
    try {
      const ghostKey = "agent:ghost-agent:chat:99999999-9999-4999-8999-999999999997";
      const delivered = store!.enqueue(
        {
          sessionKey: ghostKey,
          idempotencyKey: "perm-queue-drop",
          input: {
            kind: "user",
            text: "Message to removed agent",
            attachments: [
              {
                workspaceId: "ws-main",
                path: "uploads/clip.webm",
                fileName: "clip.webm",
                mimeType: "audio/webm",
                size: 16,
              },
            ],
            inputProvenance: { kind: "inter_session", sourceSessionKey: SENDER_CHAT_KEY, sourceTool: "teammate_send" },
            teamChat: {
              record: {
                threadId: "thread-perm-drop",
                replyId: "reply-perm-drop",
                deliveryMode: "wake",
                direction: "incoming",
                fromAgentId: "lead",
                fromSessionKey: SENDER_CHAT_KEY,
                toAgentId: "ghost-agent",
                toSessionKey: ghostKey,
                headline: "Removed agent",
              },
            },
          },
        },
        { now: fakeNow },
      );
      expect(delivered.status).toBe("queued");
      permService.start();
      await permService.drainNow();
      await permService.waitForIdle();
      await permService.drainNow();
      await permService.waitForIdle();

      expect(readReceipt(ghostKey, "perm-queue-drop")?.outcome).toBe("dropped");
      expect(readQueueRows(ghostKey)).toHaveLength(0);
      expect(failedPrepDeliveries).toEqual([delivered.deliveryId]);
      expect(senderNotices).toBe(1);
    } finally {
      permService.stop();
    }
  });

  type ModelSpec = { provider: string; model: string; reason: FailoverReason; errorText: string };
  type AppendMessageArg = Parameters<SessionManager["appendMessage"]>[0];

  function seedPriorTurn(transcript: string) {
    appendEntries(transcript, [
      {
        type: "message",
        id: "prior-u1",
        parentId: null,
        timestamp: "2026-01-01T00:00:01.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "Prior question" }],
          timestamp: fakeNow - 10_000,
        },
      },
      {
        type: "message",
        id: "prior-a1",
        parentId: "prior-u1",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Prior answer" }],
          api: "openai-completions",
          provider: "p1a",
          model: "p1a-chat",
          usage: {
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 15,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: fakeNow - 9_000,
        },
      },
    ]);
  }

  function makeAssistantMsg(
    spec: Pick<ModelSpec, "provider" | "model">,
    content: Array<Record<string, unknown>>,
    stopReason: "stop" | "error",
    errorMessage?: string,
  ): AppendMessageArg {
    return {
      role: "assistant",
      content,
      api: "openai-completions",
      provider: spec.provider,
      model: spec.model,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      ...(errorMessage ? { errorMessage } : {}),
      timestamp: fakeNow,
    } as unknown as AppendMessageArg;
  }

  function runGuardedFallbackSteps(params: {
    transcript: string;
    key: string;
    runId: string;
    promptText: string;
    models: readonly ModelSpec[];
    secondModelWork?: { kind: "answer" | "tool"; content: Array<Record<string, unknown>> };
  }) {
    const provenance = { kind: "external_user" as const, sourceChannel: "webchat", origin: "operator" as const };
    const openGuarded = () =>
      guardSessionManager(SessionManager.open(params.transcript), {
        agentId: "worker",
        sessionKey: WORKER_CHAT_KEY,
        clientMessageId: params.key,
        inputProvenance: provenance,
      });

    // Model 1 persists inbound_context, the real user row, and its empty failed assistant row.
    const sm1 = openGuarded();
    sm1.appendCustomMessageEntry(INBOUND_CONTEXT_CUSTOM_TYPE, "[system] time: 2026-12-30", false, {
      source: "request_context",
    });
    sm1.appendMessage({
      role: "user",
      content: [{ type: "text", text: params.promptText }],
      timestamp: fakeNow,
    } as unknown as AppendMessageArg);
    sm1.appendMessage(makeAssistantMsg(params.models[0], [], "error", params.models[0].errorText));
    noteAgentRunRefusedBeforeWork(params.runId, params.models[0].reason);

    // Models 2..N open a fresh guarded SessionManager, write model-snapshot + real prepareGuardedFallbackContinuation
    // (which passes model-fallback through guardSessionManager -> applyClientMessageIdToUserMessage), then fail.
    for (let idx = 1; idx < params.models.length; idx += 1) {
      const prev = params.models[idx - 1];
      const cur = params.models[idx];
      const smNext = openGuarded();
      smNext.appendCustomEntry("model-snapshot", {
        timestamp: fakeNow,
        provider: cur.provider,
        modelApi: "openai-completions",
        modelId: cur.model,
      });
      let agentMessages: AgentMessage[] = smNext
        .getBranch()
        .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
      const fakeSession = {
        agent: {
          state: {
            get messages() {
              return agentMessages;
            },
            set messages(next: AgentMessage[]) {
              agentMessages = next;
            },
          },
        },
      } as unknown as AgentSession;
      prepareGuardedFallbackContinuation({
        session: fakeSession,
        sessionManager: smNext,
        fallbackTransition: {
          fromProvider: prev.provider,
          fromModel: prev.model,
          toProvider: cur.provider,
          toModel: cur.model,
          reason: prev.errorText,
          attempt: idx,
        },
        runId: params.runId,
        sessionAgentId: "worker",
      });

      if (idx === 1 && params.secondModelWork) {
        smNext.appendMessage(makeAssistantMsg(cur, params.secondModelWork.content, "error", cur.errorText));
        smNext.clearPendingToolResults?.();
        noteAgentRunWorkStarted(params.runId, params.secondModelWork.kind);
        noteAgentRunRefusedBeforeWork(params.runId, null);
      } else {
        smNext.appendMessage(makeAssistantMsg(cur, [], "error", cur.errorText));
        noteAgentRunRefusedBeforeWork(params.runId, cur.reason);
      }
    }
  }

  it.each<{ label: string; models: ModelSpec[] }>([
    {
      label: "two models 503+503",
      models: [
        { provider: "p1a", model: "p1a-chat", reason: "overloaded", errorText: '503: {"type":"overloaded_error"}' },
        { provider: "p1b", model: "p1b-chat", reason: "overloaded", errorText: '503: {"type":"overloaded_error"}' },
      ],
    },
    {
      label: "two models 403+403",
      models: [
        {
          provider: "p1a",
          model: "p1a-chat",
          reason: "model_unavailable_on_account",
          errorText: '403: {"type":"permission_error","message":"model not available on plan"}',
        },
        {
          provider: "p1b",
          model: "p1b-chat",
          reason: "model_unavailable_on_account",
          errorText: '403: {"type":"permission_error","message":"model not available on plan"}',
        },
      ],
    },
    {
      label: "two models 429+429",
      models: [
        { provider: "p1a", model: "p1a-chat", reason: "rate_limit", errorText: '429: {"type":"rate_limit_error"}' },
        { provider: "p1b", model: "p1b-chat", reason: "rate_limit", errorText: '429: {"type":"rate_limit_error"}' },
      ],
    },
    {
      label: "three models 503+403+429",
      models: [
        { provider: "p1a", model: "p1a-chat", reason: "overloaded", errorText: '503: {"type":"overloaded_error"}' },
        {
          provider: "p1b",
          model: "p1b-chat",
          reason: "model_unavailable_on_account",
          errorText: '403: {"type":"permission_error","message":"model not available on plan"}',
        },
        { provider: "p1c", model: "p1c-chat", reason: "rate_limit", errorText: '429: {"type":"rate_limit_error"}' },
      ],
    },
  ])(
    "reclaims byte-for-byte, holds in queue with no card, then answers once on $label through real guardSessionManager and fallback continuation",
    async ({ label, models }) => {
      const transcript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
      seedPriorTurn(transcript);
      const beforeBytes = fs.readFileSync(transcript);
      const key = `guarded-multi-${label.replaceAll(/\s+/gu, "-")}`;
      const promptText = `Keep me across ${label}`;
      let tries = 0;
      let answers = 0;

      state.agentCommand.mockImplementation(async (opts: MockCommandOpts) => {
        tries += 1;
        const runId = opts.runId!;
        if (tries === 1) {
          runGuardedFallbackSteps({ transcript, key, runId, promptText, models });
          const cut = await reclaimRefused(transcript, WORKER_CHAT_KEY, "worker", key, runId, models.at(-1)!.reason);
          expect(cut).toBe(true);
          emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "error", error: models.at(-1)!.errorText } });
          throw createModelFallbackFailureError({
            message: `All models failed (${models.length})`,
            attempts: models.map((m) => ({
              provider: m.provider,
              model: m.model,
              error: m.errorText,
              reason: m.reason,
              dispatched: true,
            })),
            availableProviderIds: models.map((m) => m.provider),
            fallbackConfigured: true,
            requestedRef: `${models[0].provider}/${models[0].model}`,
          });
        }

        answers += 1;
        const smOk = guardSessionManager(SessionManager.open(transcript), {
          agentId: "worker",
          sessionKey: WORKER_CHAT_KEY,
          clientMessageId: key,
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
        });
        smOk.appendCustomMessageEntry(INBOUND_CONTEXT_CUSTOM_TYPE, "[system] time: 2026-12-30", false, {
          source: "request_context",
        });
        smOk.appendMessage({
          role: "user",
          content: [{ type: "text", text: promptText }],
          timestamp: fakeNow,
        } as unknown as AppendMessageArg);
        smOk.appendMessage(makeAssistantMsg(models[0], [{ type: "text", text: "Recovered answer" }], "stop"));
        emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
        return { payloads: [{ text: "Recovered answer" }], meta: { durationMs: 5 } };
      });

      await service!.deliver({
        sessionKey: WORKER_CHAT_KEY,
        idempotencyKey: key,
        input: {
          kind: "user",
          text: promptText,
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
        },
      });

      // Try 1: every model refuses -> transcript restored byte-for-byte, queue row waits, no card.
      service!.start();
      await service!.drainNow();
      await service!.waitForIdle();

      expect(tries).toBe(1);
      expect(fs.readFileSync(transcript).equals(beforeBytes)).toBe(true);
      const waitingRows = readQueueRows(WORKER_CHAT_KEY);
      expect(waitingRows).toHaveLength(1);
      expect(waitingRows[0]?.idempotency_key).toBe(key);
      expect(waitingRows[0]?.attempts).toBe(1);
      expect(readSessionCooldownWait(getPlayerOneDb(), WORKER_CHAT_KEY, fakeNow)?.outage).toBe(true);
      expect(readReceipt(WORKER_CHAT_KEY, key)).toBeUndefined();
      expect(
        readTranscriptRecords(transcript).filter((r) =>
          String((r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey ?? "").endsWith(
            ":system-error",
          ),
        ),
      ).toEqual([]);

      // Try 2: provider recovers -> exactly one user message, one answer, no failed/fallback/error rows.
      fakeNow = Number(waitingRows[0].available_at) + 10;
      await service!.drainNow();
      await service!.waitForIdle();

      expect(tries).toBe(2);
      expect(answers).toBe(1);
      expect(readQueueRows(WORKER_CHAT_KEY)).toEqual([]);
      expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("processed");

      const finalRecords = readTranscriptRecords(transcript);
      const newUserRows = finalRecords.filter(
        (r) => readClientMessageId(r.message) === key && !isTypedSystemEntry(r.message),
      );
      const recoveredAnswers = finalRecords.filter((r) => {
        const msg = r.message as { role?: string; content?: Array<{ text?: string }> } | undefined;
        return msg?.role === "assistant" && msg.content?.some((b) => b.text === "Recovered answer");
      });
      const failedAssistants = finalRecords.filter(
        (r) => (r.message as { stopReason?: string } | undefined)?.stopReason === "error",
      );
      const systemErrors = finalRecords.filter((r) =>
        String((r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey ?? "").endsWith(":system-error"),
      );
      const fallbackRows = finalRecords.filter((r) => readSystemEntryType(r.message) === "model-fallback");
      expect(newUserRows).toHaveLength(1);
      expect(recoveredAnswers).toHaveLength(1);
      expect(failedAssistants).toEqual([]);
      expect(systemErrors).toEqual([]);
      expect(fallbackRows).toEqual([]);
    },
  );

  it.each<{
    label: string;
    secondModelWork: { kind: "answer" | "tool"; content: Array<Record<string, unknown>> };
  }>([
    {
      label: "wrote a word",
      secondModelWork: { kind: "answer", content: [{ type: "text", text: "Partial reply" }] },
    },
    {
      label: "called a tool",
      secondModelWork: {
        kind: "tool",
        content: [{ type: "toolCall", id: "tc-partial-1", name: "context_search", arguments: { query: "status" } }],
      },
    },
  ])(
    "does not cut, keeps the card, and never replays when model 2 $label before failing",
    async ({ label, secondModelWork }) => {
      const transcript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
      seedPriorTurn(transcript);
      const key = `guarded-twin-${label.replaceAll(/\s+/gu, "-")}`;
      const models: ModelSpec[] = [
        { provider: "p1a", model: "p1a-chat", reason: "overloaded", errorText: '503: {"type":"overloaded_error"}' },
        { provider: "p1b", model: "p1b-chat", reason: "overloaded", errorText: '503: {"type":"overloaded_error"}' },
      ];
      let tries = 0;
      let lastRunId = "";

      state.agentCommand.mockImplementation(async (opts: MockCommandOpts) => {
        tries += 1;
        const runId = opts.runId!;
        lastRunId = runId;
        runGuardedFallbackSteps({
          transcript,
          key,
          runId,
          promptText: `Do work (${label})`,
          models,
          secondModelWork,
        });
        expect(tryTailTruncateRefusedTurn(transcript, key, runId)).toBe(false);
        emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "error", error: models[1].errorText } });
        throw createModelFallbackFailureError({
          message: "All models failed (2)",
          attempts: models.map((m) => ({
            provider: m.provider,
            model: m.model,
            error: m.errorText,
            reason: m.reason,
            dispatched: true,
          })),
          availableProviderIds: ["p1a", "p1b"],
          fallbackConfigured: true,
          requestedRef: "p1a/p1a-chat",
        });
      });

      await service!.deliver({
        sessionKey: WORKER_CHAT_KEY,
        idempotencyKey: key,
        input: {
          kind: "user",
          text: `Do work (${label})`,
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
        },
      });

      await drainRounds(WORKER_CHAT_KEY, 5);

      expect(tries).toBe(1);
      expect(readQueueRows(WORKER_CHAT_KEY)).toEqual([]);
      expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("dropped");

      const records = readTranscriptRecords(transcript);
      const userRows = records.filter((r) => readClientMessageId(r.message) === key && !isTypedSystemEntry(r.message));
      const fallbackRows = records.filter((r) => readSystemEntryType(r.message) === "model-fallback");
      const partialAssistant = records.find((r) => {
        const msg = r.message as { role?: string; provider?: string; content?: Array<Record<string, unknown>> };
        return msg?.role === "assistant" && msg.provider === "p1b" && (msg.content?.length ?? 0) > 0;
      });
      const systemErrorCard = records.find(
        (r) => (r.message as { idempotencyKey?: string } | undefined)?.idempotencyKey === `${lastRunId}:system-error`,
      );
      expect(userRows.length).toBeGreaterThanOrEqual(1);
      expect(fallbackRows).toHaveLength(1);
      expect(partialAssistant).toBeDefined();
      expect(systemErrorCard).toBeDefined();
    },
  );

  it("retries instead of settling as processed when a reclaimed second try hits an uncovered read-back", async () => {
    const transcript = await seedChat(WORKER_CHAT_KEY, WORKER_SESSION_ID, "worker");
    seedPriorTurn(transcript);
    const beforeBytes = fs.readFileSync(transcript);
    const awayPath = `${transcript}.away`;
    const key = "guarded-path2-uncovered";
    const models: ModelSpec[] = [
      { provider: "p1a", model: "p1a-chat", reason: "overloaded", errorText: '503: {"type":"overloaded_error"}' },
      { provider: "p1b", model: "p1b-chat", reason: "overloaded", errorText: '503: {"type":"overloaded_error"}' },
    ];
    let tries = 0;
    let answers = 0;

    state.agentCommand.mockImplementation(async (opts: MockCommandOpts) => {
      tries += 1;
      const runId = opts.runId!;
      if (tries <= 2) {
        runGuardedFallbackSteps({ transcript, key, runId, promptText: "Survive uncovered read-back", models });
        const cut = await reclaimRefused(transcript, WORKER_CHAT_KEY, "worker", key, runId, "overloaded");
        expect(cut).toBe(true);
        if (tries === 2) {
          // Move the transcript aside right after the cut: `hasPersisted` would see ENOENT (`covered: false`) with
          // `attempts === 1` (`mayHaveRun === true`) and falsely settle as `processed` unless `reclaimed` skips it.
          fs.renameSync(transcript, awayPath);
        }
        emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "error", error: models[1].errorText } });
        throw createModelFallbackFailureError({
          message: "All models failed (2)",
          attempts: models.map((m) => ({
            provider: m.provider,
            model: m.model,
            error: m.errorText,
            reason: m.reason,
            dispatched: true,
          })),
          availableProviderIds: ["p1a", "p1b"],
          fallbackConfigured: true,
          requestedRef: "p1a/p1a-chat",
        });
      }

      answers += 1;
      const smOk = guardSessionManager(SessionManager.open(transcript), {
        agentId: "worker",
        sessionKey: WORKER_CHAT_KEY,
        clientMessageId: key,
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
      });
      smOk.appendMessage({
        role: "user",
        content: [{ type: "text", text: "Survive uncovered read-back" }],
        timestamp: fakeNow,
      } as unknown as AppendMessageArg);
      smOk.appendMessage(
        makeAssistantMsg(models[0], [{ type: "text", text: "Recovered after uncovered try" }], "stop"),
      );
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
      return { payloads: [{ text: "Recovered after uncovered try" }], meta: { durationMs: 5 } };
    });

    try {
      await service!.deliver({
        sessionKey: WORKER_CHAT_KEY,
        idempotencyKey: key,
        input: {
          kind: "user",
          text: "Survive uncovered read-back",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
        },
      });

      service!.start();
      await service!.drainNow();
      await service!.waitForIdle();
      expect(tries).toBe(1);
      expect(readQueueRows(WORKER_CHAT_KEY)[0]?.attempts).toBe(1);

      fakeNow = Number(readQueueRows(WORKER_CHAT_KEY)[0].available_at) + 10;
      await service!.drainNow();
      await service!.waitForIdle();

      // Still waiting on attempt 2 (NOT settled as processed despite transcript unavailable for read-back).
      expect(tries).toBe(2);
      expect(readReceipt(WORKER_CHAT_KEY, key)).toBeUndefined();
      const rowsAfterTry2 = readQueueRows(WORKER_CHAT_KEY);
      expect(rowsAfterTry2).toHaveLength(1);
      expect(rowsAfterTry2[0]?.attempts).toBe(2);
      expect(fs.readFileSync(awayPath).equals(beforeBytes)).toBe(true);

      fs.renameSync(awayPath, transcript);
      fakeNow = Number(rowsAfterTry2[0].available_at) + 10;
      await service!.drainNow();
      await service!.waitForIdle();

      expect(tries).toBe(3);
      expect(answers).toBe(1);
      expect(readReceipt(WORKER_CHAT_KEY, key)?.outcome).toBe("processed");
      expect(
        readTranscriptRecords(transcript).filter(
          (r) => readClientMessageId(r.message) === key && !isTypedSystemEntry(r.message),
        ),
      ).toHaveLength(1);
    } finally {
      if (fs.existsSync(awayPath) && !fs.existsSync(transcript)) {
        fs.renameSync(awayPath, transcript);
      }
    }
  });
});

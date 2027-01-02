import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { createEmbeddedRunQueueHandle } from "../agents/pi-embedded-runner/run/queue-handle.js";
import {
  __testing as runsTesting,
  clearActiveEmbeddedRun,
  setActiveEmbeddedRun,
} from "../agents/pi-embedded-runner/runs.js";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import { PERMISSION_REQUEST_PENDING_LIMIT } from "../canon/permission-requests.js";
import { enqueueCommandInLane, setCommandLaneConcurrency } from "../process/command-queue.js";
import { onSessionTranscriptUpdate, type SessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { createFilePermissionRequestPendingStore } from "./host.js";
import {
  PERMISSION_REQUEST_ENTRY_TYPE,
  configurePermissionRequests,
  listPermissionRequests,
  raisePermissionRequest,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
  restorePendingPermissionRequests,
  type PermissionRequestAgent,
  type PermissionRequestHost,
} from "./registry.js";

const sessionState = vi.hoisted(() => ({
  entries: new Map<string, { sessionId: string; transcriptPath: string }>(),
}));

vi.mock("../gateway/session-utils.lookup.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../gateway/session-utils.lookup.js")>();
  return {
    ...original,
    loadSessionEntry: (sessionKey: string) => {
      const fixture = sessionState.entries.get(sessionKey);
      return {
        cfg: {},
        storePath: fixture ? path.join(path.dirname(fixture.transcriptPath), "sessions.json") : undefined,
        entry: fixture
          ? {
              sessionId: fixture.sessionId,
              sessionFile: fixture.transcriptPath,
            }
          : undefined,
        canonicalKey: sessionKey,
      };
    },
  };
});

const { appendSystemEntryInSessionLane } = await import("../gateway/system-entry.js");

const AGENTS: Record<string, PermissionRequestAgent> = {
  main: { id: "main", name: "Nova", sandboxed: false },
  helper: { id: "helper", name: "Helper", sandboxed: false },
};

const EVERYTHING = { kind: "mode" as const, mode: "everything" as const };

type TranscriptMessageRow = {
  type?: string;
  id?: string;
  parentId?: string | null;
  message?: {
    role?: string;
    toolCallId?: string;
    idempotencyKey?: string;
    playerOneSystem?: {
      type?: string;
      data?: Record<string, unknown>;
    };
  };
};

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function assistantToolCall(toolCallId: string, timestamp: number) {
  return {
    role: "assistant" as const,
    content: [{ type: "toolCall" as const, id: toolCallId, name: "permission_request", arguments: { kind: "mode" } }],
    api: "openai-responses" as const,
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
    stopReason: "toolUse" as const,
    timestamp,
  };
}

function assistantReply(text: string, timestamp: number) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "openai-responses" as const,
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
    stopReason: "stop" as const,
    timestamp,
  };
}

function readMessageRows(transcriptPath: string): TranscriptMessageRow[] {
  return fs
    .readFileSync(transcriptPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as TranscriptMessageRow)
    .filter((entry) => entry.type === "message");
}

function requestedCardsIn(transcriptPath: string, requestId?: string): TranscriptMessageRow[] {
  return readMessageRows(transcriptPath).filter((row) => {
    const sys = row.message?.playerOneSystem;
    if (sys?.type !== PERMISSION_REQUEST_ENTRY_TYPE || sys.data?.event !== "requested") {
      return false;
    }
    return requestId ? sys.data?.requestId === requestId : true;
  });
}

describe("permission request card written at once and tied to its card across restarts", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    resetPermissionRequestsForTests();
    runsTesting.resetActiveEmbeddedRuns();
    sessionState.entries.clear();
  });

  afterEach(() => {
    resetPermissionRequestsForTests();
    runsTesting.resetActiveEmbeddedRuns();
    sessionState.entries.clear();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createSessionFixture(sessionKey: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perm-card-at-once-"));
    tempDirs.push(dir);
    const sessionManager = guardSessionManager(SessionManager.create(dir, dir), { sessionKey });
    sessionManager.appendMessage({ role: "user", content: "please ask for access", timestamp: 1 });
    sessionManager.appendMessage(assistantToolCall("tc-1", 2));
    const sessionFile = sessionManager.getSessionFile();
    if (!sessionFile) {
      throw new Error("expected persisted session file");
    }
    const transcriptPath = path.resolve(sessionFile);
    const header = JSON.parse(fs.readFileSync(transcriptPath, "utf8").split(/\r?\n/, 1)[0]) as { id: string };
    const pendingPath = path.join(dir, "permission-requests-pending.json");
    sessionState.entries.set(sessionKey, { sessionId: header.id, transcriptPath });
    return { dir, sessionId: header.id, sessionManager, transcriptPath, pendingPath };
  }

  function installHost(pendingPath: string) {
    const store = createFilePermissionRequestPendingStore({ filePath: pendingPath });
    const host = {
      describeAgent: vi.fn(async (id: string) => AGENTS[id] ?? null),
      apply: vi.fn(async () => {}),
      appendPassive: vi.fn((params: Parameters<PermissionRequestHost["appendPassive"]>[0]) =>
        (
          appendSystemEntryInSessionLane as (
            entry: Parameters<PermissionRequestHost["appendPassive"]>[0],
            opts?: { allowActiveRun?: boolean },
          ) => Promise<unknown>
        )(params, { allowActiveRun: true }),
      ),
      deliverTurn: vi.fn(async () => ({ ok: true })),
      ringBell: vi.fn(async () => {}),
      clearBell: vi.fn(async () => {}),
      store,
      log: { warn: vi.fn(), error: vi.fn() },
    };
    configurePermissionRequests(host as PermissionRequestHost);
    return host;
  }

  function registerRunningTurn(sessionId: string, sessionKey: string, sessionManager: SessionManager) {
    const fakeSession = {
      isStreaming: true,
      agent: { state: { isStreaming: true }, steer: vi.fn() },
      steer: vi.fn(async () => {}),
      sessionManager,
    } as unknown as AgentSession;
    const handle = createEmbeddedRunQueueHandle({
      session: fakeSession,
      isCompacting: () => false,
      abort: () => {},
      origin: { provider: "webchat" },
      runAbortSignal: new AbortController().signal,
      runId: "run-1",
    });
    setActiveEmbeddedRun(sessionId, handle, sessionKey, "main");
    return handle;
  }

  it("writes and broadcasts the permission card before the asking turn ends, without forking or synthesizing tool results", async () => {
    const sessionKey = `agent:main:card-before-turn-end-${Date.now()}`;
    const { sessionId, sessionManager, transcriptPath, pendingPath } = createSessionFixture(sessionKey);
    installHost(pendingPath);

    const lane = resolveSessionLane(sessionKey);
    setCommandLaneConcurrency(lane, 1);
    const turnGate = createDeferred();
    const updates: SessionTranscriptUpdate[] = [];
    const unsubscribe = onSessionTranscriptUpdate((u) => updates.push(u));
    const handle = registerRunningTurn(sessionId, sessionKey, sessionManager);

    const turnTask = enqueueCommandInLane(lane, async () => {
      await turnGate.promise;
    });

    try {
      const raised = await Promise.race([
        raisePermissionRequest({
          requesterId: "main",
          targetId: "helper",
          change: EVERYTHING,
          reason: "needs access",
          sessionKey,
        }),
        new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 200)),
      ]);

      expect(raised).not.toBe("timed_out");
      if (raised === "timed_out" || !raised.ok) {
        throw new Error(`expected raise to succeed immediately, got ${JSON.stringify(raised)}`);
      }

      // Card is already written to the transcript on disk and pushed live BEFORE the turn ends.
      const cardsMidTurn = requestedCardsIn(transcriptPath, raised.record.id);
      expect(cardsMidTurn).toHaveLength(1);
      expect(cardsMidTurn[0]?.message?.playerOneSystem?.data).toMatchObject({
        event: "requested",
        requestId: raised.record.id,
        cardOnly: true,
      });
      expect(
        updates.some(
          (u) =>
            u.sessionKey === sessionKey &&
            (u.message as { idempotencyKey?: string } | undefined)?.idempotencyKey ===
              `${PERMISSION_REQUEST_ENTRY_TYPE}:${raised.record.id}:requested`,
        ),
      ).toBe(true);

      // No synthetic toolResult was flushed while tc-1 is still running.
      expect(readMessageRows(transcriptPath).filter((row) => row.message?.role === "toolResult")).toHaveLength(0);

      // Tool finishes and final assistant reply lands; parent chain stays linear (no fork) and no duplicate card appears.
      const toolResultId = sessionManager.appendMessage({
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "permission_request",
        content: [{ type: "text", text: "Waiting on card." }],
        isError: false,
        timestamp: 4,
      });
      const replyId = sessionManager.appendMessage(assistantReply("I put up the card.", 5));

      clearActiveEmbeddedRun(sessionId, handle, sessionKey);
      turnGate.resolve();
      await turnTask;

      const rows = readMessageRows(transcriptPath);
      expect(requestedCardsIn(transcriptPath, raised.record.id)).toHaveLength(1);
      const cardRow = requestedCardsIn(transcriptPath, raised.record.id)[0];
      const toolResultRow = rows.find((row) => row.id === toolResultId);
      const replyRow = rows.find((row) => row.id === replyId);
      expect(toolResultRow?.parentId).toBe(cardRow.id);
      expect(replyRow?.parentId).toBe(toolResultId);
    } finally {
      unsubscribe();
      clearActiveEmbeddedRun(sessionId, handle, sessionKey);
      turnGate.resolve();
      await turnTask;
    }
  });

  it("after a mid-turn restart, keeps the already-written card and restores an answerable request without duplicating it", async () => {
    const liveKey = `agent:main:restart-live-${Date.now()}`;
    const live = createSessionFixture(liveKey);
    installHost(live.pendingPath);
    const lane = resolveSessionLane(liveKey);
    setCommandLaneConcurrency(lane, 1);
    const turnGate = createDeferred();
    const handle = registerRunningTurn(live.sessionId, liveKey, live.sessionManager);
    const turnTask = enqueueCommandInLane(lane, async () => {
      await turnGate.promise;
    });

    let liveId: string;
    try {
      const raised = await Promise.race([
        raisePermissionRequest({
          requesterId: "main",
          targetId: "helper",
          change: EVERYTHING,
          reason: "mid-turn ask",
          sessionKey: liveKey,
        }),
        new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 200)),
      ]);
      expect(raised).not.toBe("timed_out");
      if (raised === "timed_out" || !raised.ok) {
        throw new Error("expected mid-turn raise to succeed");
      }
      liveId = raised.record.id;

      // Simulate restart BEFORE the turn ends.
      clearActiveEmbeddedRun(live.sessionId, handle, liveKey);
      resetPermissionRequestsForTests();
      const hostAfter = installHost(live.pendingPath);

      expect(await restorePendingPermissionRequests()).toEqual({ restored: 1, expired: 0 });
      expect(requestedCardsIn(live.transcriptPath, liveId)).toHaveLength(1);
      const approved = await resolvePermissionRequest({ id: liveId, decision: "approve", resolvedBy: "operator" });
      expect(approved.ok).toBe(true);
      expect(hostAfter.apply).toHaveBeenCalledTimes(1);
    } finally {
      clearActiveEmbeddedRun(live.sessionId, handle, liveKey);
      turnGate.resolve();
      await turnTask;
    }
  });

  it("enforces the pending limit under parallel asks and frees the slot if a card write fails", async () => {
    const gate = createDeferred();
    let inAppend = 0;
    const allFiveEntered = createDeferred();
    const appendPassive = vi.fn(async () => {
      inAppend += 1;
      const callIndex = inAppend;
      if (inAppend === PERMISSION_REQUEST_PENDING_LIMIT) {
        allFiveEntered.resolve();
      }
      await gate.promise;
      return callIndex === 2 ? { ok: false, error: "disk full" } : { ok: true };
    });
    configurePermissionRequests({
      describeAgent: vi.fn(async (id: string) => AGENTS[id] ?? null),
      apply: vi.fn(async () => {}),
      appendPassive,
      deliverTurn: vi.fn(async () => ({ ok: true })),
      log: { warn: vi.fn(), error: vi.fn() },
    });

    const parallel = Array.from({ length: PERMISSION_REQUEST_PENDING_LIMIT + 2 }, (_, index) =>
      raisePermissionRequest({
        requesterId: "main",
        targetId: "helper",
        change: { kind: "tools", allow: [`tool_${index}`] },
        reason: `parallel ${index}`,
        sessionKey: "agent:main:parallel-limit",
      }),
    );

    await allFiveEntered.promise;
    await Promise.resolve();
    gate.resolve();
    const results = await Promise.all(parallel);
    expect(results.filter((entry) => entry.ok)).toHaveLength(PERMISSION_REQUEST_PENDING_LIMIT - 1);
    expect(results.filter((entry) => !entry.ok)).toHaveLength(3);
    expect(appendPassive).toHaveBeenCalledTimes(PERMISSION_REQUEST_PENDING_LIMIT);
    expect(listPermissionRequests({ status: "pending" })).toHaveLength(PERMISSION_REQUEST_PENDING_LIMIT - 1);

    // The failed card write released its pending slot, so a follow-up ask succeeds.
    const followUp = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["tool_after_fail"] },
      reason: "slot freed",
      sessionKey: "agent:main:parallel-limit",
    });
    expect(followUp.ok).toBe(true);
    expect(listPermissionRequests({ status: "pending" })).toHaveLength(PERMISSION_REQUEST_PENDING_LIMIT);
  });

  it("refuses to create a pending request when writing the card fails, and never writes duplicate cards", async () => {
    const failKey = `agent:main:card-write-fail-${Date.now()}`;
    const failFixture = createSessionFixture(failKey);
    const failStore = createFilePermissionRequestPendingStore({ filePath: failFixture.pendingPath });
    configurePermissionRequests({
      describeAgent: vi.fn(async (id: string) => AGENTS[id] ?? null),
      apply: vi.fn(async () => {}),
      appendPassive: vi.fn(async () => ({ ok: false, error: "transcript file not found" })),
      deliverTurn: vi.fn(async () => ({ ok: true })),
      store: failStore,
      log: { warn: vi.fn(), error: vi.fn() },
    });

    const failed = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: EVERYTHING,
      reason: "cannot write card",
      sessionKey: failKey,
    });
    expect(failed.ok).toBe(false);
    expect(listPermissionRequests()).toEqual([]);
    expect(failStore.load()).toEqual([]);

    // No duplicate card across concurrent identical raises, repeated raises, turn end, and restart restore.
    resetPermissionRequestsForTests();
    const dedupeKey = `agent:main:no-dup-${Date.now()}`;
    const dedupe = createSessionFixture(dedupeKey);
    installHost(dedupe.pendingPath);
    const lane = resolveSessionLane(dedupeKey);
    setCommandLaneConcurrency(lane, 1);
    const turnGate = createDeferred();
    const handle = registerRunningTurn(dedupe.sessionId, dedupeKey, dedupe.sessionManager);
    const turnTask = enqueueCommandInLane(lane, async () => {
      await turnGate.promise;
    });

    try {
      const [first, concurrent] = await Promise.all([
        raisePermissionRequest({
          requesterId: "main",
          targetId: "helper",
          change: EVERYTHING,
          reason: "first",
          sessionKey: dedupeKey,
        }),
        raisePermissionRequest({
          requesterId: "main",
          targetId: "helper",
          change: EVERYTHING,
          reason: "second",
          sessionKey: dedupeKey,
        }),
      ]);
      expect(first.ok && concurrent.ok).toBe(true);
      if (!first.ok || !concurrent.ok) {
        throw new Error("expected both raises to succeed");
      }
      expect(concurrent.record.id).toBe(first.record.id);

      const repeat = await raisePermissionRequest({
        requesterId: "main",
        targetId: "helper",
        change: EVERYTHING,
        reason: "third",
        sessionKey: dedupeKey,
      });
      expect(repeat.ok && repeat.deduplicated).toBe(true);

      // End turn and simulate restart + restore -> still exactly one card in transcript.
      clearActiveEmbeddedRun(dedupe.sessionId, handle, dedupeKey);
      turnGate.resolve();
      await turnTask;

      resetPermissionRequestsForTests();
      installHost(dedupe.pendingPath);
      expect(await restorePendingPermissionRequests()).toEqual({ restored: 1, expired: 0 });
      expect(requestedCardsIn(dedupe.transcriptPath, first.record.id)).toHaveLength(1);
    } finally {
      clearActiveEmbeddedRun(dedupe.sessionId, handle, dedupeKey);
      turnGate.resolve();
      await turnTask;
    }
  });
});

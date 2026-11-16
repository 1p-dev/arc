import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __testing as embeddedRunsTesting,
  clearActiveEmbeddedRun,
  isEmbeddedPiRunActive,
  setActiveEmbeddedRun,
} from "../agents/pi-embedded-runner/runs.js";
import { startStuckReplyEvents } from "../gateway/stuck-reply-events.js";
import { emitAgentEvent, resetAgentEventsForTest } from "../infra/agent-events.js";
import { onDiagnosticEvent, resetDiagnosticEventsForTest } from "../infra/diagnostic-events.js";
import { resetDomainEventBusForTests, subscribeDomainEvents } from "../infra/domain-events/bus.js";
import type { DomainEvent } from "../infra/domain-events/types.js";
import {
  diagnosticSessionStates,
  getDiagnosticSessionStateCountForTest,
  getDiagnosticSessionState,
  pruneDiagnosticSessionStates,
  resetDiagnosticSessionStateForTest,
} from "./diagnostic-session-state.js";
import {
  DEFAULT_STUCK_SESSION_WARN_MS,
  getStuckTurnNotice,
  logSessionStateChange,
  noteDiagnosticSessionProgress,
  resetDiagnosticStateForTest,
  resolveStuckSessionWarnMs,
  startDiagnosticHeartbeat,
} from "./diagnostic.js";

describe("diagnostic session state pruning", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetDiagnosticSessionStateForTest();
  });

  afterEach(() => {
    resetDiagnosticSessionStateForTest();
    vi.useRealTimers();
  });

  it("evicts stale idle session states", () => {
    getDiagnosticSessionState({ sessionId: "stale-1" });
    expect(getDiagnosticSessionStateCountForTest()).toBe(1);

    vi.advanceTimersByTime(31 * 60 * 1000);
    getDiagnosticSessionState({ sessionId: "fresh-1" });

    expect(getDiagnosticSessionStateCountForTest()).toBe(1);
  });

  it("caps tracked session states to a bounded max", () => {
    const now = Date.now();
    for (let i = 0; i < 2001; i += 1) {
      diagnosticSessionStates.set(`session-${i}`, {
        sessionId: `session-${i}`,
        lastActivity: now + i,
        state: "idle",
        queueDepth: 1,
      });
    }
    pruneDiagnosticSessionStates(now + 2002, true);

    expect(getDiagnosticSessionStateCountForTest()).toBe(2000);
  });

  it("reuses keyed session state when later looked up by sessionId", () => {
    const keyed = getDiagnosticSessionState({
      sessionId: "s1",
      sessionKey: "agent:main:discord:channel:c1",
    });
    const bySessionId = getDiagnosticSessionState({ sessionId: "s1" });

    expect(bySessionId).toBe(keyed);
    expect(bySessionId.sessionKey).toBe("agent:main:discord:channel:c1");
    expect(getDiagnosticSessionStateCountForTest()).toBe(1);
  });
});

describe("logger import side effects", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("does not mkdir at import time", async () => {
    vi.useRealTimers();
    vi.resetModules();

    const mkdirSpy = vi.spyOn(fs, "mkdirSync");

    await import("./logger.js");

    expect(mkdirSpy).not.toHaveBeenCalled();
  });
});

describe("stuck session diagnostics threshold", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetDiagnosticStateForTest();
    resetDiagnosticEventsForTest();
  });

  afterEach(() => {
    resetDiagnosticEventsForTest();
    resetDiagnosticStateForTest();
    vi.useRealTimers();
  });

  it("uses the configured diagnostics.stuckSessionWarnMs threshold", () => {
    const events: Array<{ type: string }> = [];
    const unsubscribe = onDiagnosticEvent((event) => {
      events.push({ type: event.type });
    });
    try {
      startDiagnosticHeartbeat({
        diagnostics: {
          enabled: true,
          stuckSessionWarnMs: 30_000,
        },
      });
      logSessionStateChange({ sessionId: "s1", sessionKey: "main", state: "processing" });
      vi.advanceTimersByTime(61_000);
    } finally {
      unsubscribe();
    }

    expect(events.filter((event) => event.type === "session.stuck")).toHaveLength(1);
  });

  it("falls back to default threshold when config is absent", () => {
    const events: Array<{ type: string }> = [];
    const unsubscribe = onDiagnosticEvent((event) => {
      events.push({ type: event.type });
    });
    try {
      startDiagnosticHeartbeat();
      logSessionStateChange({ sessionId: "s2", sessionKey: "main", state: "processing" });
      vi.advanceTimersByTime(31_000);
    } finally {
      unsubscribe();
    }

    expect(events.filter((event) => event.type === "session.stuck")).toHaveLength(0);
  });

  it("uses default threshold for invalid values", () => {
    expect(resolveStuckSessionWarnMs({ diagnostics: { stuckSessionWarnMs: -1 } })).toBe(DEFAULT_STUCK_SESSION_WARN_MS);
    expect(resolveStuckSessionWarnMs({ diagnostics: { stuckSessionWarnMs: 0 } })).toBe(DEFAULT_STUCK_SESSION_WARN_MS);
    expect(resolveStuckSessionWarnMs()).toBe(DEFAULT_STUCK_SESSION_WARN_MS);
  });
});

describe("stuck-turn notice (#778)", () => {
  // A webchat reply hung for ten hours and left no trace: stuck detection ran
  // only with diagnostics enabled, counted turn length rather than silence, and
  // said nothing to the chat.
  const sessionId = "stuck-session";
  const sessionKey = "agent:main:web:stuck";
  const runId = "stuck-run";
  const FIVE_MINUTES = 5 * 60_000;
  let published: DomainEvent[] = [];
  let handle: Parameters<typeof setActiveEmbeddedRun>[1];

  const noticesOf = (type: DomainEvent["type"]) => published.filter((event) => event.type === type);

  beforeEach(() => {
    vi.useFakeTimers();
    resetDiagnosticStateForTest();
    resetDiagnosticEventsForTest();
    resetDomainEventBusForTests();
    resetAgentEventsForTest();
    embeddedRunsTesting.resetActiveEmbeddedRuns();
    published = [];
    subscribeDomainEvents((event) => published.push(event));
    // The gateway's bridge from the heartbeat to the durable event outbox, as
    // the server starts it beside the heartbeat.
    startStuckReplyEvents();
    handle = {
      queueMessage: vi.fn(async () => {}),
      steerCustom: vi.fn(() => ({})),
      isStreaming: () => true,
      isCompacting: () => false,
      abort: vi.fn(),
    } as unknown as Parameters<typeof setActiveEmbeddedRun>[1];
    // Diagnostics off, as on every install by default: the notice does not
    // depend on the telemetry switch.
    startDiagnosticHeartbeat({ diagnostics: { enabled: false } });
    setActiveEmbeddedRun(sessionId, handle, sessionKey, "main");
  });

  afterEach(() => {
    embeddedRunsTesting.resetActiveEmbeddedRuns();
    resetDomainEventBusForTests();
    resetAgentEventsForTest();
    resetDiagnosticEventsForTest();
    resetDiagnosticStateForTest();
    vi.useRealTimers();
  });

  it("waits five minutes of no progress by default", () => {
    expect(DEFAULT_STUCK_SESSION_WARN_MS).toBe(FIVE_MINUTES);
  });

  it("tells the chat once, keeps saying it while the turn is silent, and never stops the turn", () => {
    vi.advanceTimersByTime(FIVE_MINUTES - 1_000);
    expect(noticesOf("chat.reply.stuck")).toHaveLength(0);
    expect(getStuckTurnNotice(sessionKey)).toBeNull();

    // The heartbeat ticks every 30 s, so the notice lands within one tick.
    vi.advanceTimersByTime(31_000);
    expect(noticesOf("chat.reply.stuck")).toHaveLength(1);
    expect(noticesOf("chat.reply.stuck")[0]).toMatchObject({
      entityType: "chat_reply",
      entityId: sessionKey,
      payload: { sessionId },
    });
    expect(getStuckTurnNotice(sessionKey)).not.toBeNull();

    // Twenty more silent minutes: still one notice, still standing.
    vi.advanceTimersByTime(20 * 60_000);
    expect(noticesOf("chat.reply.stuck")).toHaveLength(1);
    expect(getStuckTurnNotice(sessionKey)).not.toBeNull();

    // Only Stop ends it.
    expect(handle.abort).not.toHaveBeenCalled();
    expect(isEmbeddedPiRunActive(sessionId)).toBe(true);
  });

  it("goes when the turn makes progress again, and comes back for a later stall", () => {
    vi.advanceTimersByTime(FIVE_MINUTES + 30_000);
    expect(noticesOf("chat.reply.stuck")).toHaveLength(1);

    emitAgentEvent({ runId, sessionKey, stream: "tool", data: { phase: "result", name: "exec" } });

    expect(getStuckTurnNotice(sessionKey)).toBeNull();
    expect(noticesOf("chat.reply.stuck.cleared")).toHaveLength(1);
    expect(noticesOf("chat.reply.stuck.cleared")[0]).toMatchObject({
      entityId: sessionKey,
      payload: { reason: "progress" },
    });

    vi.advanceTimersByTime(FIVE_MINUTES + 30_000);
    expect(noticesOf("chat.reply.stuck")).toHaveLength(2);
    expect(handle.abort).not.toHaveBeenCalled();
  });

  it("is not taken down by a later turn queued behind the stuck one", () => {
    vi.advanceTimersByTime(FIVE_MINUTES + 30_000);
    expect(getStuckTurnNotice(sessionKey)).not.toBeNull();

    // The operator sends again: that turn waits on the session's lane behind
    // the stuck one and says so, which is no progress of the stuck turn's.
    emitAgentEvent({
      runId: "queued-behind",
      sessionKey,
      stream: "lifecycle",
      data: { phase: "queued", lane: `session:${sessionKey}`, queuedAhead: 0, activeCount: 1 },
    });

    expect(getStuckTurnNotice(sessionKey)).not.toBeNull();
    expect(noticesOf("chat.reply.stuck.cleared")).toHaveLength(0);
  });

  it("never calls a turn stuck while it keeps making progress, however long it runs", () => {
    // A provider event every four minutes (thinking, say) for forty minutes.
    for (let index = 0; index < 10; index += 1) {
      vi.advanceTimersByTime(4 * 60_000);
      noteDiagnosticSessionProgress({ sessionId, sessionKey });
    }
    expect(noticesOf("chat.reply.stuck")).toHaveLength(0);
    expect(getStuckTurnNotice(sessionKey)).toBeNull();
  });

  it("takes the notice down when the run ends", () => {
    vi.advanceTimersByTime(FIVE_MINUTES + 30_000);
    expect(getStuckTurnNotice(sessionKey)).not.toBeNull();

    clearActiveEmbeddedRun(sessionId, handle, sessionKey);

    expect(getStuckTurnNotice(sessionKey)).toBeNull();
    expect(noticesOf("chat.reply.stuck.cleared")[0]).toMatchObject({ payload: { reason: "ended" } });
  });
});

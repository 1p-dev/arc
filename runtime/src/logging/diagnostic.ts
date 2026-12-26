import { loadConfig } from "../config/config.js";
import type { PlayerOneConfig } from "../config/config.js";
import { getAgentRunContext, isQueuedLifecycleEvent, onAgentEvent } from "../infra/agent-events.js";
import { emitDiagnosticEvent } from "../infra/diagnostic-events.js";
import { startPeriodicTask } from "../infra/periodic-tasks.js";
import {
  diagnosticSessionStates,
  findDiagnosticSessionState,
  getDiagnosticSessionState,
  getDiagnosticSessionStateCountForTest as getDiagnosticSessionStateCountForTestImpl,
  pruneDiagnosticSessionStates,
  resetDiagnosticSessionStateForTest,
  type SessionRef,
  type SessionState,
  type SessionStateValue,
} from "./diagnostic-session-state.js";
import { createSubsystemLogger } from "./subsystem.js";

const diag = createSubsystemLogger("diagnostic");

const webhookStats = {
  received: 0,
  processed: 0,
  errors: 0,
  lastReceived: 0,
};

let lastActivityAt = 0;
/**
 * How long a turn may make no progress before its chat is told it looks stuck
 * (#778). Progress is any event of the run -- a provider event, thinking
 * included, a tool starting or finishing, a lifecycle step -- so this measures
 * silence, not the length of the turn.
 *
 * Five minutes, the top of the operator's three-to-five range, for two
 * reasons. The automatic recoveries come first: a provider that never answers
 * is cut at three minutes (the first-content deadline) and one that goes
 * silent mid-stream at five (`PROVIDER_STREAM_STALL_TIMEOUT_MS`), and either
 * hands the turn to fallback, which is progress; the notice is for what
 * nothing else recovers, such as a tool that never returns. And quiet but
 * healthy work is common -- a long command, a wait on a helper chat -- so a
 * shorter threshold would show the notice on turns that were fine.
 */
export const DEFAULT_STUCK_SESSION_WARN_MS = 5 * 60_000;
const MIN_STUCK_SESSION_WARN_MS = 1_000;
const MAX_STUCK_SESSION_WARN_MS = 24 * 60 * 60 * 1000;
let commandPollBackoffRuntimePromise: Promise<typeof import("../agents/command-poll-backoff.runtime.js")> | null = null;

function loadCommandPollBackoffRuntime() {
  commandPollBackoffRuntimePromise ??= import("../agents/command-poll-backoff.runtime.js");
  return commandPollBackoffRuntimePromise;
}

function markActivity() {
  lastActivityAt = Date.now();
}

export function resolveStuckSessionWarnMs(config?: PlayerOneConfig): number {
  const raw = config?.diagnostics?.stuckSessionWarnMs;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_STUCK_SESSION_WARN_MS;
  }
  const rounded = Math.floor(raw);
  if (rounded < MIN_STUCK_SESSION_WARN_MS || rounded > MAX_STUCK_SESSION_WARN_MS) {
    return DEFAULT_STUCK_SESSION_WARN_MS;
  }
  return rounded;
}

export function logWebhookReceived(params: { channel: string; updateType?: string; chatId?: number | string }) {
  webhookStats.received += 1;
  webhookStats.lastReceived = Date.now();
  if (diag.isEnabled("debug")) {
    diag.debug(
      `webhook received: channel=${params.channel} type=${params.updateType ?? "unknown"} chatId=${
        params.chatId ?? "unknown"
      } total=${webhookStats.received}`,
    );
  }
  emitDiagnosticEvent({
    type: "webhook.received",
    channel: params.channel,
    updateType: params.updateType,
    chatId: params.chatId,
  });
  markActivity();
}

export function logWebhookProcessed(params: {
  channel: string;
  updateType?: string;
  chatId?: number | string;
  durationMs?: number;
}) {
  webhookStats.processed += 1;
  if (diag.isEnabled("debug")) {
    diag.debug(
      `webhook processed: channel=${params.channel} type=${
        params.updateType ?? "unknown"
      } chatId=${params.chatId ?? "unknown"} duration=${params.durationMs ?? 0}ms processed=${webhookStats.processed}`,
    );
  }
  emitDiagnosticEvent({
    type: "webhook.processed",
    channel: params.channel,
    updateType: params.updateType,
    chatId: params.chatId,
    durationMs: params.durationMs,
  });
  markActivity();
}

export function logWebhookError(params: {
  channel: string;
  updateType?: string;
  chatId?: number | string;
  error: string;
}) {
  webhookStats.errors += 1;
  diag.error(
    `webhook error: channel=${params.channel} type=${params.updateType ?? "unknown"} chatId=${
      params.chatId ?? "unknown"
    } error="${params.error}" errors=${webhookStats.errors}`,
  );
  emitDiagnosticEvent({
    type: "webhook.error",
    channel: params.channel,
    updateType: params.updateType,
    chatId: params.chatId,
    error: params.error,
  });
  markActivity();
}

export function logMessageQueued(params: {
  sessionId?: string;
  sessionKey?: string;
  channel?: string;
  source: string;
}) {
  const state = getDiagnosticSessionState(params);
  state.queueDepth += 1;
  state.lastActivity = Date.now();
  if (diag.isEnabled("debug")) {
    diag.debug(
      `message queued: sessionId=${state.sessionId ?? "unknown"} sessionKey=${
        state.sessionKey ?? "unknown"
      } source=${params.source} queueDepth=${state.queueDepth} sessionState=${state.state}`,
    );
  }
  emitDiagnosticEvent({
    type: "message.queued",
    sessionId: state.sessionId,
    sessionKey: state.sessionKey,
    channel: params.channel,
    source: params.source,
    queueDepth: state.queueDepth,
  });
  markActivity();
}

export function logMessageProcessed(params: {
  channel: string;
  messageId?: number | string;
  chatId?: number | string;
  sessionId?: string;
  sessionKey?: string;
  durationMs?: number;
  outcome: "completed" | "skipped" | "error";
  reason?: string;
  error?: string;
}) {
  const wantsLog = params.outcome === "error" ? diag.isEnabled("error") : diag.isEnabled("debug");
  if (wantsLog) {
    const payload = `message processed: channel=${params.channel} chatId=${
      params.chatId ?? "unknown"
    } messageId=${params.messageId ?? "unknown"} sessionId=${
      params.sessionId ?? "unknown"
    } sessionKey=${params.sessionKey ?? "unknown"} outcome=${params.outcome} duration=${
      params.durationMs ?? 0
    }ms${params.reason ? ` reason=${params.reason}` : ""}${params.error ? ` error="${params.error}"` : ""}`;
    if (params.outcome === "error") {
      diag.error(payload);
    } else {
      diag.debug(payload);
    }
  }
  emitDiagnosticEvent({
    type: "message.processed",
    channel: params.channel,
    chatId: params.chatId,
    messageId: params.messageId,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    durationMs: params.durationMs,
    outcome: params.outcome,
    reason: params.reason,
    error: params.error,
  });
  markActivity();
}

export function logSessionStateChange(
  params: SessionRef & {
    state: SessionStateValue;
    reason?: string;
    /** The session's live run ended: what was steered into it went with it. */
    runEnded?: boolean;
    /** The turn is on its way to its attempt (`noteTurnStarting`). Any later change of state ends that. */
    starting?: boolean;
  },
) {
  const state = getDiagnosticSessionState(params);
  const isProbeSession = state.sessionId?.startsWith("probe-") ?? false;
  const prevState = state.state;
  state.state = params.state;
  state.starting = params.starting === true;
  state.lastActivity = Date.now();
  // A new attempt starting is progress; the run ending takes the notice with it.
  clearStuckNotice(state, params.state === "processing" ? "progress" : "ended", state.lastActivity);
  if (params.state === "idle") {
    // Each steer into a live run adds one, and a run that ends has taken what
    // was steered into it or handed it back to its own queue: one step down per
    // run end left the rest counted forever (a state with depth is never
    // pruned), and the heartbeat's `queued` read 7 on mai with nothing waiting.
    // Anything else going idle (a dispatch finishing) releases only its own.
    state.queueDepth = params.runEnded ? 0 : Math.max(0, state.queueDepth - 1);
  }
  if (!isProbeSession && diag.isEnabled("debug")) {
    diag.debug(
      `session state: sessionId=${state.sessionId ?? "unknown"} sessionKey=${
        state.sessionKey ?? "unknown"
      } prev=${prevState} new=${params.state} reason="${params.reason ?? ""}" queueDepth=${state.queueDepth}`,
    );
  }
  emitDiagnosticEvent({
    type: "session.state",
    sessionId: state.sessionId,
    sessionKey: state.sessionKey,
    prevState,
    state: params.state,
    reason: params.reason,
    queueDepth: state.queueDepth,
  });
  markActivity();
}

/**
 * A turn has made no progress for the stuck threshold (#778). Said once per
 * stall: the warning goes to the log, and the `session.stuck` event reaches the
 * gateway, which records it in the durable domain event outbox and tells the
 * chat to show its "this reply looks stuck" notice
 * (`gateway/stuck-reply-events.ts`). Nothing here stops the turn; only the
 * person pressing Stop does.
 */
export function logSessionStuck(params: SessionRef & { state: SessionStateValue; ageMs: number }) {
  const state = getDiagnosticSessionState(params);
  const now = Date.now();
  state.stuckNoticeAt = now;
  diag.warn(
    `stuck session: sessionId=${state.sessionId ?? "unknown"} sessionKey=${
      state.sessionKey ?? "unknown"
    } state=${params.state} age=${Math.round(params.ageMs / 1000)}s queueDepth=${state.queueDepth} ` +
      (state.starting
        ? `(no progress before its first request; the chat shows a stuck notice)`
        : `(no progress; the chat shows a stuck notice, the turn keeps running until Stop)`),
  );
  emitDiagnosticEvent({
    type: "session.stuck",
    sessionId: state.sessionId,
    sessionKey: state.sessionKey,
    state: params.state,
    ageMs: params.ageMs,
    queueDepth: state.queueDepth,
  });
  markActivity();
}

function clearStuckNotice(state: SessionState, reason: "progress" | "ended", now: number): void {
  const noticeAt = state.stuckNoticeAt;
  if (noticeAt === undefined) {
    return;
  }
  state.stuckNoticeAt = undefined;
  diag.info(
    `stuck session cleared: sessionId=${state.sessionId ?? "unknown"} sessionKey=${
      state.sessionKey ?? "unknown"
    } reason=${reason} noticeFor=${Math.round((now - noticeAt) / 1000)}s`,
  );
  emitDiagnosticEvent({
    type: "session.stuck.cleared",
    sessionId: state.sessionId,
    sessionKey: state.sessionKey,
    reason,
    noticeAt,
  });
}

/**
 * The run for this session did something: a provider event, a tool step, a
 * lifecycle step. Keeps the stuck threshold measuring silence rather than turn
 * length, and takes down a stuck notice the moment the turn moves again. One
 * map lookup, so it can sit on the per-event path.
 */
export function noteDiagnosticSessionProgress(ref: SessionRef): void {
  const state = findDiagnosticSessionState(ref);
  if (!state) {
    return;
  }
  const now = Date.now();
  state.lastActivity = now;
  clearStuckNotice(state, "progress", now);
}

/**
 * A turn has its place in the lanes. It counts as running from here, so the stuck notice also covers the model list,
 * the plugin hooks and the model lookup before its attempt registers (`setActiveEmbeddedRun`).
 */
export function noteTurnStarting({ sessionId, sessionKey }: SessionRef): void {
  logSessionStateChange({ sessionId, sessionKey, state: "processing", reason: "run_starting", starting: true });
}

/** Ends that count for a turn that left before its attempt registered. An attempt ends its own. */
export function noteTurnLeft({ sessionId, sessionKey }: SessionRef): void {
  if (findDiagnosticSessionState({ sessionId, sessionKey })?.starting) {
    logSessionStateChange({ sessionId, sessionKey, state: "idle", reason: "run_left_at_start", runEnded: true });
  }
}

/** The stuck notice currently standing for this chat, for its activity snapshot. */
export function getStuckTurnNotice(
  sessionKey: string,
): { noticeAt: number; lastProgressAt: number; starting?: true } | null {
  const state = findDiagnosticSessionState({ sessionKey });
  if (!state || state.state !== "processing" || state.stuckNoticeAt === undefined) {
    return null;
  }
  return {
    noticeAt: state.stuckNoticeAt,
    lastProgressAt: state.lastActivity,
    ...(state.starting ? { starting: true as const } : {}),
  };
}

/** `source` is what the task is (`turn@<session key>#<run id>`), from the enqueuer; ids only. */
export function logLaneEnqueue(lane: string, queueSize: number, source?: string) {
  diag.debug(`lane enqueue: lane=${lane} queueSize=${queueSize} source=${source ?? "-"}`);
  emitDiagnosticEvent({
    type: "queue.lane.enqueue",
    lane,
    queueSize,
  });
  markActivity();
}

export function logLaneDequeue(lane: string, waitMs: number, queueSize: number, source?: string) {
  diag.debug(`lane dequeue: lane=${lane} waitMs=${waitMs} queueSize=${queueSize} source=${source ?? "-"}`);
  emitDiagnosticEvent({
    type: "queue.lane.dequeue",
    lane,
    queueSize,
    waitMs,
  });
  markActivity();
}

export function logRunAttempt(params: SessionRef & { runId: string; attempt: number }) {
  diag.debug(
    `run attempt: sessionId=${params.sessionId ?? "unknown"} sessionKey=${
      params.sessionKey ?? "unknown"
    } runId=${params.runId} attempt=${params.attempt}`,
  );
  emitDiagnosticEvent({
    type: "run.attempt",
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    runId: params.runId,
    attempt: params.attempt,
  });
  markActivity();
}

export function logToolLoopAction(
  params: SessionRef & {
    toolName: string;
    level: "warning" | "critical";
    action: "warn" | "block";
    detector: "generic_repeat" | "known_poll_no_progress" | "global_circuit_breaker" | "ping_pong";
    count: number;
    message: string;
    pairedToolName?: string;
  },
) {
  const payload = `tool loop: sessionId=${params.sessionId ?? "unknown"} sessionKey=${
    params.sessionKey ?? "unknown"
  } tool=${params.toolName} level=${params.level} action=${params.action} detector=${
    params.detector
  } count=${params.count}${params.pairedToolName ? ` pairedTool=${params.pairedToolName}` : ""} message="${params.message}"`;
  if (params.level === "critical") {
    diag.error(payload);
  } else {
    diag.warn(payload);
  }
  emitDiagnosticEvent({
    type: "tool.loop",
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    toolName: params.toolName,
    level: params.level,
    action: params.action,
    detector: params.detector,
    count: params.count,
    message: params.message,
    pairedToolName: params.pairedToolName,
  });
  markActivity();
}

export function logActiveRuns() {
  const activeSessions = Array.from(diagnosticSessionStates.entries())
    .filter(([, s]) => s.state === "processing")
    .map(([id, s]) => `${id}(q=${s.queueDepth},age=${Math.round((Date.now() - s.lastActivity) / 1000)}s)`);
  diag.debug(`active runs: count=${activeSessions.length} sessions=[${activeSessions.join(", ")}]`);
  markActivity();
}

let heartbeatInterval: NodeJS.Timeout | null = null;
let stopProgressListener: (() => void) | null = null;

export function startDiagnosticHeartbeat(config?: PlayerOneConfig) {
  if (heartbeatInterval) {
    return;
  }
  // Every agent event is progress for its session: tool steps and lifecycle
  // steps here, provider events through the stream wrapper's own hook. A run
  // still waiting in a lane has done nothing yet, so its `queued` is not.
  stopProgressListener = onAgentEvent((evt) => {
    if (isQueuedLifecycleEvent(evt)) {
      return;
    }
    const sessionKey = evt.sessionKey ?? getAgentRunContext(evt.runId)?.sessionKey;
    if (sessionKey) {
      noteDiagnosticSessionProgress({ sessionKey });
    }
  });
  const runHeartbeat = () => {
    const now = Date.now();
    pruneDiagnosticSessionStates(now, true);
    const activeCount = Array.from(diagnosticSessionStates.values()).filter((s) => s.state === "processing").length;
    const waitingCount = Array.from(diagnosticSessionStates.values()).filter((s) => s.state === "waiting").length;
    const totalQueued = Array.from(diagnosticSessionStates.values()).reduce((sum, s) => sum + s.queueDepth, 0);
    const hasActivity =
      lastActivityAt > 0 || webhookStats.received > 0 || activeCount > 0 || waitingCount > 0 || totalQueued > 0;
    if (!hasActivity) {
      return;
    }
    if (now - lastActivityAt > 120_000 && activeCount === 0 && waitingCount === 0) {
      return;
    }

    diag.debug(
      `heartbeat: webhooks=${webhookStats.received}/${webhookStats.processed}/${webhookStats.errors} active=${activeCount} waiting=${waitingCount} queued=${totalQueued}`,
    );
    emitDiagnosticEvent({
      type: "diagnostic.heartbeat",
      webhooks: {
        received: webhookStats.received,
        processed: webhookStats.processed,
        errors: webhookStats.errors,
      },
      active: activeCount,
      waiting: waitingCount,
      queued: totalQueued,
    });

    void loadCommandPollBackoffRuntime()
      .then(({ pruneStaleCommandPolls }) => {
        for (const [, state] of diagnosticSessionStates) {
          pruneStaleCommandPolls(state);
        }
      })
      .catch((err) => {
        diag.debug(`command-poll-backoff prune failed: ${String(err)}`);
      });

    if (activeCount === 0) {
      return;
    }
    // Read only when a turn is running: the heartbeat now runs on every
    // install (#778), and an idle one has nothing to measure.
    let heartbeatConfig = config;
    if (!heartbeatConfig) {
      try {
        heartbeatConfig = loadConfig();
      } catch {
        heartbeatConfig = undefined;
      }
    }
    const stuckSessionWarnMs = resolveStuckSessionWarnMs(heartbeatConfig);
    for (const [, state] of diagnosticSessionStates) {
      const ageMs = now - state.lastActivity;
      if (state.state === "processing" && ageMs > stuckSessionWarnMs && state.stuckNoticeAt === undefined) {
        logSessionStuck({
          sessionId: state.sessionId,
          sessionKey: state.sessionKey,
          state: state.state,
          ageMs,
        });
      }
    }
  };
  // Through the periodic seam: the body above is synchronous end to end, so the
  // prefix charged to `timer:diagnostic-heartbeat` IS the tick, and a block on
  // this 30s cadence arrives naming it instead of naming nothing.
  heartbeatInterval = startPeriodicTask({
    name: "diagnostic-heartbeat",
    intervalMs: 30_000,
    run: runHeartbeat,
    unref: true,
  });
}

export function stopDiagnosticHeartbeat() {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  stopProgressListener?.();
  stopProgressListener = null;
}

export function getDiagnosticSessionStateCountForTest(): number {
  return getDiagnosticSessionStateCountForTestImpl();
}

export function resetDiagnosticStateForTest(): void {
  resetDiagnosticSessionStateForTest();
  webhookStats.received = 0;
  webhookStats.processed = 0;
  webhookStats.errors = 0;
  webhookStats.lastReceived = 0;
  lastActivityAt = 0;
  stopDiagnosticHeartbeat();
}

export { diag as diagnosticLogger };

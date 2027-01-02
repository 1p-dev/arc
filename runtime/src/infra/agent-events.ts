import type { SessionInputRunDelivery } from "../agents/session-input/types.js";
import type { VerboseLevel } from "../auto-reply/thinking.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import type { TeamChatRunContext } from "../sessions/team-chat.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";

export type AgentEventStream = "lifecycle" | "tool" | "assistant" | "error" | (string & {});

export type AgentEventPayload = {
  runId: string;
  seq: number;
  stream: AgentEventStream;
  ts: number;
  data: Record<string, unknown>;
  sessionKey?: string;
};

type AgentEventInput = Omit<AgentEventPayload, "seq" | "ts">;

type DeferredTerminalEvent = {
  pending?: AgentEventInput;
};

export type AgentRunContext = {
  sessionKey?: string;
  /** Re-prove a generation inside a caller-owned transcript write lock. */
  beforeTranscriptWrite?: () => void | Promise<void>;
  verboseLevel?: VerboseLevel;
  isSentry?: boolean;
  inputProvenance?: InputProvenance;
  inputSystemEntry?: InputSystemEntry;
  /** Preserve the external destination if a terminal recovery starts a fresh turn. */
  delivery?: SessionInputRunDelivery;
  teamChat?: TeamChatRunContext;
  /** When the input queue took the message that started this run: its start lifts no halt newer than that. */
  queuedAt?: number;
  /** Whether control UI clients should receive chat/agent updates for this run. */
  isControlUiVisible?: boolean;
  /**
   * The provider/model pair of the dispatch currently producing output, written
   * by the embedded runner at its dispatch point (#489, so the OpenAI-compatible
   * streaming surfaces can label each chunk with the model that produced it).
   *
   * Distinct from the REQUESTED model: model fallback and mid-turn continuation
   * can change it during a run, and the LAST write is the pair that produced the
   * most recent output. Absent until something actually dispatches -- a candidate
   * passed over on context fit, or an account that fails credential resolution,
   * never writes -- so a reader with no value should fall back to the requested
   * id, which is the behaviour that predates this field.
   */
  activeProvider?: string;
  activeModel?: string;
  /**
   * `audio_say` has spoken in this run (#748). Set by the embedded runner when
   * the tool succeeds, and read on every later model call of the run, in this
   * attempt or a fallback's, to leave Speak back's "call audio_say first" block
   * out of the trailing context (`run/attach-trailing-model-context.ts`). Gone
   * with the run's context, so the next run asks for its own clip.
   */
  speakBackSpoken?: boolean;
  /** The run waited an overloaded provider out (`provider_wait`), so a failure after that is the overload's. */
  waitedOutOverload?: boolean;
  /**
   * The gateway connection id of the live chat UI (browser or Sidekick phone)
   * that started or steered this turn. Used by reply alerts so an operator who
   * is actively running a turn from a live chat client is not alerted for its
   * own reply while that connection remains live.
   */
  initiatorConnId?: string;
  /** Scheduled job id when a cron run owns this turn. */
  cronJobId?: string;
};

type AgentEventState = {
  seqByRun: Map<string, number>;
  listeners: Set<(evt: AgentEventPayload) => void>;
  runContextById: Map<string, AgentRunContext>;
  deferredTerminalEvents: Map<string, DeferredTerminalEvent>;
};

const AGENT_EVENT_STATE_KEY = Symbol.for("player-one.agentEvents.state");

const state = resolveGlobalSingleton<AgentEventState>(AGENT_EVENT_STATE_KEY, () => ({
  seqByRun: new Map<string, number>(),
  listeners: new Set<(evt: AgentEventPayload) => void>(),
  runContextById: new Map<string, AgentRunContext>(),
  deferredTerminalEvents: new Map<string, DeferredTerminalEvent>(),
}));

export function registerAgentRunContext(runId: string, context: AgentRunContext) {
  if (!runId) {
    return;
  }
  const existing = state.runContextById.get(runId);
  if (!existing) {
    state.runContextById.set(runId, { ...context });
    return;
  }
  if (context.sessionKey && existing.sessionKey !== context.sessionKey) {
    existing.sessionKey = context.sessionKey;
  }
  if (context.beforeTranscriptWrite) {
    existing.beforeTranscriptWrite = context.beforeTranscriptWrite;
  }
  if (context.verboseLevel && existing.verboseLevel !== context.verboseLevel) {
    existing.verboseLevel = context.verboseLevel;
  }
  if (context.isControlUiVisible !== undefined) {
    existing.isControlUiVisible = context.isControlUiVisible;
  }
  if (context.isSentry !== undefined && existing.isSentry !== context.isSentry) {
    existing.isSentry = context.isSentry;
  }
  if (context.inputProvenance) {
    existing.inputProvenance = context.inputProvenance;
  }
  if (context.inputSystemEntry) {
    existing.inputSystemEntry = context.inputSystemEntry;
  }
  if (context.delivery) {
    existing.delivery = context.delivery;
  }
  if (context.teamChat) {
    existing.teamChat = context.teamChat;
  }
  if (context.queuedAt !== undefined) {
    existing.queuedAt = context.queuedAt;
  }
  if (context.initiatorConnId) {
    existing.initiatorConnId = context.initiatorConnId;
  }
  if (context.cronJobId !== undefined) {
    existing.cronJobId = context.cronJobId;
  }
}

export function attachChatUiConnToSessionRuns(sessionKey: string, connId: string) {
  const normalizedSessionKey = sessionKey.trim().toLowerCase();
  const normalizedConnId = connId.trim();
  if (!normalizedSessionKey || !normalizedConnId) {
    return;
  }
  for (const ctx of state.runContextById.values()) {
    if (ctx.sessionKey?.trim().toLowerCase() === normalizedSessionKey) {
      ctx.initiatorConnId = normalizedConnId;
    }
  }
}

export function getAgentRunContext(runId: string) {
  return state.runContextById.get(runId);
}

export function clearAgentRunContext(runId: string) {
  state.runContextById.delete(runId);
}

export function resetAgentRunContextForTest() {
  state.runContextById.clear();
}

function isTerminalErrorEvent(event: AgentEventInput): boolean {
  return event.stream === "lifecycle" && event.data.phase === "error" && event.data.fallbackPending !== true;
}

/** The lifecycle phase of a run waiting in a command lane to start (agents/pi-embedded-runner/queued-runs.ts). */
export const QUEUED_LIFECYCLE_PHASE = "queued";

/**
 * A run's `queued` event says where it waits, not that it did anything, so it
 * is no progress for its session: a hung turn ahead of it on the same session
 * stays hung.
 */
export function isQueuedLifecycleEvent(event: { stream: string; data: Record<string, unknown> }): boolean {
  return event.stream === "lifecycle" && event.data.phase === QUEUED_LIFECYCLE_PHASE;
}

/**
 * The run's last lifecycle event: it ended (finished or aborted) or failed for
 * good. An attempt error with a model fallback still pending is not one.
 */
export function isTerminalLifecycleEvent(event: { stream: string; data: Record<string, unknown> }): boolean {
  if (event.stream !== "lifecycle") {
    return false;
  }
  const phase = event.data.phase;
  return phase === "end" || (phase === "error" && event.data.fallbackPending !== true);
}

/**
 * Set on a run's `end` when its turn was cut short on purpose (a stop, a newer
 * message, its chat moved to the Trash) or never ran (`commands/agent.ts`, a
 * coding harness's turn). Such an end is no answer, so a relay that reports
 * the run to another session says nothing of it: whoever cut it says what
 * happened (`agents/acp-spawn-parent-stream.ts`), or the end notice does for
 * them (`TURN_CUT_LIFECYCLE_FIELD`).
 */
export const CUT_SHORT_LIFECYCLE_FIELD = "cutShort";

/** The run's `end`, for a turn cut short on purpose (`CUT_SHORT_LIFECYCLE_FIELD`). */
export function isCutShortLifecycleEnd(event: { stream: string; data: Record<string, unknown> }): boolean {
  return event.stream === "lifecycle" && event.data.phase === "end" && event.data[CUT_SHORT_LIFECYCLE_FIELD] === true;
}

/** How a harness's running turn was cut short by someone: their stop, or a new message of theirs. */
export type TurnCutWhy = "stop" | "new-message";

/**
 * Beside `cutShort`, when the turn was cut by someone the end can name: who
 * (`"operator"`, or the key of the session whose message cut it) and how. The
 * manager that gave the turn its task is told and woken by the end notice
 * (`gateway/session-end-notices.ts`), unless it cut the turn itself. Absent
 * for a cut its manager's halt, the Trash or the gateway made: those tell
 * their own story.
 */
export const TURN_CUT_LIFECYCLE_FIELD = "cutBy";

export type TurnCut = { by: string; why: TurnCutWhy };

/** The cut a lifecycle `end`'s data names (`TURN_CUT_LIFECYCLE_FIELD`), if it is a cut short turn's. */
export function turnCutOf(data: Record<string, unknown> | undefined): TurnCut | undefined {
  if (data?.phase !== "end" || data[CUT_SHORT_LIFECYCLE_FIELD] !== true) {
    return undefined;
  }
  const cut = data[TURN_CUT_LIFECYCLE_FIELD] as { by?: unknown; why?: unknown } | undefined;
  const by = typeof cut?.by === "string" ? cut.by.trim() : "";
  return by && (cut?.why === "stop" || cut?.why === "new-message") ? { by, why: cut.why } : undefined;
}

/**
 * Hold a run's terminal lifecycle error until its user turn is durable. Inner
 * runners can discover failure before the command boundary has finished its
 * transcript recovery; releasing the event afterwards keeps the system error
 * row in the correct order without suppressing attempt-level fallback events.
 */
export function deferAgentTerminalError(runId: string): {
  hasPending: () => boolean;
  flush: () => boolean;
  cancel: () => void;
} {
  const deferred: DeferredTerminalEvent = {};
  state.deferredTerminalEvents.set(runId, deferred);
  let active = true;

  const release = (emit: boolean): boolean => {
    if (!active) {
      return false;
    }
    active = false;
    if (state.deferredTerminalEvents.get(runId) === deferred) {
      state.deferredTerminalEvents.delete(runId);
    }
    const pending = deferred.pending;
    deferred.pending = undefined;
    if (emit && pending) {
      emitAgentEvent(pending);
      return true;
    }
    return false;
  };

  return {
    hasPending: () => active && deferred.pending !== undefined,
    flush: () => release(true),
    cancel: () => {
      release(false);
    },
  };
}

/**
 * Own the terminal lifecycle boundary for a direct embedded run. This is for
 * callers such as provider probes that handle errors themselves instead of
 * delegating terminal ownership to model fallback.
 */
export function createAgentRunLifecycleOwner(params: { runId: string; sessionKey?: string }): {
  observe: (event: { stream: string; data: Record<string, unknown> }) => void;
  end: () => boolean;
  error: (error: string) => boolean;
} {
  let terminalObserved = false;

  const close = (data: Record<string, unknown>): boolean => {
    if (terminalObserved) {
      return false;
    }
    terminalObserved = true;
    emitAgentEvent({
      runId: params.runId,
      sessionKey: params.sessionKey,
      stream: "lifecycle",
      data: { ...data, endedAt: Date.now() },
    });
    return true;
  };

  return {
    observe: (event) => {
      if (isTerminalLifecycleEvent(event)) {
        terminalObserved = true;
      }
    },
    end: () => close({ phase: "end" }),
    error: (error) => close({ phase: "error", error }),
  };
}

export function emitAgentEvent(event: AgentEventInput) {
  const deferred = state.deferredTerminalEvents.get(event.runId);
  if (deferred && isTerminalErrorEvent(event)) {
    // Keep the latest event: the model-fallback boundary can replace an
    // attempt error with the final aggregated failure for the same run.
    deferred.pending = event;
    return;
  }
  const nextSeq = (state.seqByRun.get(event.runId) ?? 0) + 1;
  state.seqByRun.set(event.runId, nextSeq);
  const context = state.runContextById.get(event.runId);
  const isControlUiVisible = context?.isControlUiVisible ?? true;
  const eventSessionKey =
    typeof event.sessionKey === "string" && event.sessionKey.trim() ? event.sessionKey : undefined;
  const sessionKey = isControlUiVisible ? (eventSessionKey ?? context?.sessionKey) : undefined;
  const enriched: AgentEventPayload = {
    ...event,
    sessionKey,
    seq: nextSeq,
    ts: Date.now(),
  };
  notifyListeners(state.listeners, enriched);
}

export function onAgentEvent(listener: (evt: AgentEventPayload) => void) {
  return registerListener(state.listeners, listener);
}

export function resetAgentEventsForTest() {
  state.seqByRun.clear();
  state.listeners.clear();
  state.runContextById.clear();
  state.deferredTerminalEvents.clear();
}

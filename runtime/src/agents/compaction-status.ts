import fs from "node:fs";
import type { Agent } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import {
  appendSystemEntryToSessionManager,
  appendSystemEntryToTranscript,
  type AppendSystemEntryResult,
} from "../gateway/system-entry.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import type { SessionPin } from "../sessions/session-pins.js";
import { openTranscriptSync, readTranscriptFileSync } from "../sessions/transcript-file.js";
import type { CompactionTriggerPolicyDiagnostics } from "./compaction-boundaries.js";
import type { CompactionCallUsage } from "./compaction-cache-call.js";
import { formatPostCompactionDuePinsReminder } from "./pins/pre-compaction-pins-format.js";

export const COMPACTION_STATUS_ROLLUP_KEY = "compaction:status";

/**
 * Tell attached clients a compaction is starting or finishing, right now.
 *
 * The durable status entry is the RECORD; this is the LIVE signal, and the two
 * are not interchangeable. A browser reads the durable entry out of a
 * transcript snapshot, which during a run generally arrives only once the run
 * is over -- so a compaction lasting a minute or more rendered as a chat that
 * sat doing nothing, then jumped. Every compaction path must emit this,
 * including the ones that skip the durable write because another layer owns it.
 *
 * Kept beside the durable writer on purpose: adding a compaction path and
 * remembering only one of the two is the mistake this pairing exists to make
 * obvious.
 */
export function emitCompactionActivity(params: {
  runId: string;
  phase: "start" | "end";
  completed?: boolean;
  /**
   * The chat's canonical key. A turn's run registers its own, but a run that
   * only compacts or the separate compactor may have none, and a chat drops a
   * frame that names no session.
   */
  sessionKey?: string;
  /**
   * The episode, as `chat.compaction.start` names it: a tab that hears this
   * frame before that event names its card by it, and keeps the card when the
   * event arrives.
   */
  episodeId?: string;
}): void {
  emitAgentEvent({
    runId: params.runId,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    stream: "compaction",
    data: {
      phase: params.phase,
      ...(params.phase === "end" ? { completed: params.completed === true } : {}),
      ...(params.episodeId ? { episodeId: params.episodeId } : {}),
    },
  });
}

/**
 * The compaction episode's states, in the order they happen.
 *
 * `requested` is the first durable fact of an episode: somebody asked, and the
 * transcript records who and when before any work starts. Every later edge
 * joins to it by `operationId`, so a reload, another client or a later reader
 * sees one ordered sequence rather than inferring a compaction from a chip
 * that was on screen at the time.
 */
export const COMPACTION_STATUS_STATE_VALUES = [
  "requested",
  "running",
  "completed",
  "cancelled",
  "failed",
  "skipped",
] as const;

export type CompactionStatusState = (typeof COMPACTION_STATUS_STATE_VALUES)[number];

/**
 * States in which the episode is still going. A request with no terminal edge
 * IS a compaction in progress -- that is the whole point of writing the request
 * down, and it is what lets a client that loaded mid-compaction render the
 * right phase from persisted entries alone.
 */
export const OPEN_COMPACTION_STATUS_STATES: readonly CompactionStatusState[] = ["requested", "running"];

export function isOpenCompactionStatusState(state: unknown): state is CompactionStatusState {
  return typeof state === "string" && (OPEN_COMPACTION_STATUS_STATES as readonly string[]).includes(state);
}

/** Who asked for this compaction. Recorded on the `requested` entry. */
export const COMPACTION_REQUEST_SOURCE_VALUES = ["user", "agent", "auto"] as const;

export type CompactionRequestSource = (typeof COMPACTION_REQUEST_SOURCE_VALUES)[number];

/**
 * Why the runtime asked, when the request source is `auto`: the session's
 * trigger, idle, or a request that did not fit (the provider's overflow, or
 * no room left to reply). Recorded on the `requested` entry, so the session's
 * list of compactions can say what started each (gateway/compaction-report-facts.ts).
 */
export const COMPACTION_AUTO_CAUSE_VALUES = ["trigger", "idle", "overflow"] as const;

export type CompactionAutoCause = (typeof COMPACTION_AUTO_CAUSE_VALUES)[number];

export function isCompactionAutoCause(value: unknown): value is CompactionAutoCause {
  return typeof value === "string" && (COMPACTION_AUTO_CAUSE_VALUES as readonly string[]).includes(value);
}

export type CompactionRequestFacts = {
  /**
   * Deliberately NOT `source`: `data.source` already carries the literal
   * "compaction" and is what every reader matches the entry family on
   * (ui/src/lib/message-converter.ts). Reusing it would break all of them.
   */
  requestSource: CompactionRequestSource;
  /** An opaque requester id where there is one. Omitted for `auto`. */
  requestedBy?: string;
  /** Only with `auto`: why the runtime asked. Absent on entries written before it was recorded. */
  autoCause?: CompactionAutoCause;
  /** ISO 8601. */
  requestedAt: string;
};

export type CompactionStatusReductivenessDiagnostics = {
  sourcePrefixTokens: number;
  replacementTokens: number;
  minimumSavingsTokens: number;
  savingsTokens: number;
};

export type CompactionStatusTriggerPolicyDiagnostics = CompactionTriggerPolicyDiagnostics;

export type CompactionStatusDetails = {
  triggerPolicy?: CompactionStatusTriggerPolicyDiagnostics;
  reductiveness?: CompactionStatusReductivenessDiagnostics;
  /** Provider-reported usage of the summary call, including `reasoning` when exposed. */
  summaryUsage?: CompactionCallUsage;
  /** Whole-prompt token count estimated after compaction (immutable prompt + remaining transcript). */
  tokensAfter?: number;
};

export type CompactionStatusCompletedDiagnostics = {
  reportStatus?: "persisted" | "reportless";
  reportWriteStatus?: "appended" | "deduplicated";
  reportEntryId?: string;
  reportIndexed?: boolean;
  reportFailureReason?: string;
  details?: CompactionStatusDetails;
};

export type CompactionStatusReportDiagnostics = CompactionStatusCompletedDiagnostics & {
  reportStatus: "persisted" | "reportless";
};

const COMPACTION_MARKER_TAIL_BYTES = 1024 * 1024;

export function readCompletedCompactionOperationId(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const meta = (message as { playerOneSystem?: unknown }).playerOneSystem;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  const typedMeta = meta as { type?: unknown; data?: unknown };
  if (typedMeta.type !== "compaction" || !typedMeta.data || typeof typedMeta.data !== "object") {
    return undefined;
  }
  const data = typedMeta.data as Record<string, unknown>;
  const operationId = typeof data.operationId === "string" ? data.operationId.trim() : "";
  return data.source === "compaction" && data.event === "status" && data.state === "completed" && operationId
    ? operationId
    : undefined;
}

/**
 * The last `COMPACTION_MARKER_TAIL_BYTES` of a transcript, as whole lines.
 *
 * Bounded by the window and never by the transcript: a session that has run for
 * a month is read in the same fixed number of bytes as one opened this morning.
 * The first line of a windowed read is dropped because it is a fragment.
 */
function readTranscriptTailLines(transcriptPath: string): string[] {
  try {
    const size = fs.statSync(transcriptPath).size;
    let content: string;
    if (size <= COMPACTION_MARKER_TAIL_BYTES) {
      // turn-path: whole-read allowed because the branch is taken only when the
      // whole file is smaller than the tail window, so the read is bounded by
      // COMPACTION_MARKER_TAIL_BYTES and not by the transcript.
      content = readTranscriptFileSync(transcriptPath);
    } else {
      const descriptor = openTranscriptSync(transcriptPath);
      try {
        const buffer = Buffer.allocUnsafe(COMPACTION_MARKER_TAIL_BYTES);
        const bytesRead = fs.readSync(
          descriptor,
          buffer,
          0,
          COMPACTION_MARKER_TAIL_BYTES,
          size - COMPACTION_MARKER_TAIL_BYTES,
        );
        content = buffer.toString("utf8", 0, bytesRead);
      } finally {
        fs.closeSync(descriptor);
      }
      const firstNewline = content.indexOf("\n");
      content = firstNewline >= 0 ? content.slice(firstNewline + 1) : "";
    }
    return content.split(/\r?\n/);
  } catch {
    // A missing or unreadable transcript reads as no lines.
    return [];
  }
}

function readMarkerFromTranscriptTail(transcriptPath: string): string | undefined {
  const lines = readTranscriptTailLines(transcriptPath);
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]?.trim();
    if (!line) {
      continue;
    }
    try {
      const parsed = JSON.parse(line) as { message?: unknown };
      const marker = readCompletedCompactionOperationId(parsed.message);
      if (marker) {
        return marker;
      }
    } catch {
      // Ignore malformed and partial tail lines.
    }
  }
  return undefined;
}

/** One durable edge of an episode, as it reads back off the transcript. */
export type CompactionStatusEdgeRow = {
  operationId: string;
  state: CompactionStatusState;
};

/** One status edge with everything its entry's data carries: who asked, the trigger, the outcome's diagnostics. */
export type CompactionStatusEdgeData = CompactionStatusEdgeRow & { data: Readonly<Record<string, unknown>> };

/** The status edge a transcript message carries, with its entry's whole data, if it carries one. */
export function readCompactionStatusEdgeData(message: unknown): CompactionStatusEdgeData | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const meta = (message as { playerOneSystem?: unknown }).playerOneSystem;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  const typedMeta = meta as { type?: unknown; data?: unknown };
  if (typedMeta.type !== "compaction" || !typedMeta.data || typeof typedMeta.data !== "object") {
    return undefined;
  }
  const data = typedMeta.data as Record<string, unknown>;
  if (data.source !== "compaction" || data.event !== "status") {
    return undefined;
  }
  const operationId = typeof data.operationId === "string" ? data.operationId.trim() : "";
  const state = data.state;
  if (!operationId || typeof state !== "string" || !COMPACTION_STATUS_STATE_VALUES.includes(state as never)) {
    return undefined;
  }
  return { operationId, state: state as CompactionStatusState, data };
}

/** The status edge a transcript message carries, if it carries one. */
export function readCompactionStatusEdge(message: unknown): CompactionStatusEdgeRow | undefined {
  const edge = readCompactionStatusEdgeData(message);
  return edge ? { operationId: edge.operationId, state: edge.state } : undefined;
}

/**
 * Every status edge in the tail of a transcript, in transcript order.
 *
 * Boot-path only, and deliberately the same bounded window the completed-marker
 * read uses: the edges a restart has to reconcile are the ones the dead process
 * was writing when it died, which are at the end of the file by construction.
 */
export function readCompactionStatusEdgesFromTranscriptTail(transcriptPath: string): CompactionStatusEdgeRow[] {
  const edges: CompactionStatusEdgeRow[] = [];
  for (const raw of readTranscriptTailLines(transcriptPath)) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    let parsed: { message?: unknown };
    try {
      parsed = JSON.parse(line) as { message?: unknown };
    } catch {
      // Ignore malformed and partial tail lines.
      continue;
    }
    const edge = readCompactionStatusEdge(parsed.message);
    if (edge) {
      edges.push(edge);
    }
  }
  return edges;
}

export function readLatestCompletedCompactionMarker(params: {
  sessionManager?: Pick<SessionManager, "getEntries">;
  transcriptPath?: string;
  /** The marker, or the literal `"none"` when the transcript has no completed compaction. */
}): string {
  if (params.sessionManager) {
    const entries = params.sessionManager.getEntries();
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (entry?.type !== "message") {
        continue;
      }
      const marker = readCompletedCompactionOperationId(entry.message);
      if (marker) {
        return marker;
      }
    }
  }
  return (params.transcriptPath && readMarkerFromTranscriptTail(params.transcriptPath)) || "none";
}

type CompactionStatusParams = {
  operationId: string;
  state: CompactionStatusState;
  runId?: string;
  trigger?: string;
  reason?: string;
  report?: CompactionStatusCompletedDiagnostics;
  /** Only meaningful on `requested`; ignored on every other edge. */
  request?: CompactionRequestFacts;
  /**
   * Only meaningful on `completed`: the names of the tools still loaded in the
   * session, so the model knows what it need not load again. Names only, never
   * schemas.
   */
  loadedTools?: readonly string[];
  /**
   * Only meaningful on `completed`: active `pre-compaction` pins that were due
   * for this compaction without a prior reminder turn (asked-for compaction,
   * lowered trigger ceiling, or idle compaction).
   */
  duePreCompactionPins?: readonly SessionPin[];
};

/**
 * The compactor's reasons for a skip that means nothing needed compacting:
 * no real conversation, pi's own refusal of a cut that leaves nothing before
 * it (a chat whose only older turn is one long message), and the request
 * service's word for a compactor that ran and found nothing.
 */
const NEEDLESS_SKIP_REASONS: ReadonlySet<string> = new Set([
  "no real conversation messages",
  "no_real_history",
  "nothing to compact",
  "nothing_to_compact",
]);
/** The same said in a context engine's own words, as `/compact` has always read them. */
const NEEDLESS_SKIP_PHRASES = ["nothing to compact", "already compacted", "below threshold"] as const;

/**
 * A skip that means nothing needed compacting, as against one that could not
 * reduce the thread. The one rule: the skipped entry's text and its `needless`
 * mark, the end of the chat's episode (`benign`) and `/compact`'s silence all
 * read it, so the chat, the settings modal and the command agree.
 */
export function isNeedlessCompactionSkip(reason: string | undefined): boolean {
  if (reason === undefined) {
    return true;
  }
  const text = reason.trim().toLowerCase();
  return NEEDLESS_SKIP_REASONS.has(text) || NEEDLESS_SKIP_PHRASES.some((phrase) => text.includes(phrase));
}

function skippedCompactionStatusText(reason?: string): string {
  if (isNeedlessCompactionSkip(reason)) {
    return "Conversation compaction was not needed.";
  }
  switch (reason) {
    case "base_prompt_exceeds_model_window":
      return "Conversation cannot be compacted enough for this model: the fixed part of the prompt (instructions and tools) is already larger than its context window. Start a new chat or pick a model with a bigger window.";
    case "newest_turn_exceeds_model_window":
      // Says what to DO. The previous wording ("the newest turn must remain
      // intact") described an internal rule and left the operator with no move,
      // which is how a stuck thread stayed stuck.
      return "Conversation compaction could not run: the most recent message and its replies are too large to keep whole for this model. Start a new chat, or remove the large attachment or pasted text from the last message.";
    case "keep_recent_consumed_history":
      return "Conversation compaction could not reduce the thread any further.";
    case "account_pools_unreadable":
      return "Conversation compaction did not run: the account pools could not be read.";
    default:
      return "Conversation compaction did not reduce the thread.";
  }
}

/**
 * The completed entry is the one the model resumes from: it follows the
 * checkpoint in the model's context (the lifecycle is model-visible, ruling
 * D-C), so it carries the instruction to run any post-compaction checks first
 * and then continue, the names of the tools that are still loaded so the model
 * does not reload them, and any `pre-compaction` pins that were due without a
 * reminder turn before the compaction. It is a fact the runtime knows, stated
 * once here for every source of compaction; the model says whatever it says in
 * the conversation's language. The person no longer sees a "Compacted (a -> b)"
 * notice in the thread: the episode badge is the visible outcome (operator
 * ruling 2026-09-16, amended 2026-12-01).
 */
function completedCompactionStatusText(
  loadedTools?: readonly string[],
  duePreCompactionPins?: readonly SessionPin[],
): string {
  const names = (loadedTools ?? []).map((name) => name.trim()).filter(Boolean);
  // "Once", and where it ran: a kept part can show again the end of what the
  // summary covers, and the request to compact, and without this the next reply
  // told the operator of a second compaction (dev host, rolls 13 to 15).
  const continuation =
    "The conversation was compacted once, here: the summary and the messages between it and this notice come from before the compaction, so a step both show happened once. If your instructions, skills or pins give you checks to run after a compaction, run them now, before anything else, including any message that follows this notice; then continue where you left off.";
  const base =
    names.length === 0
      ? continuation
      : `${continuation} These tools are still loaded in this session and need not be loaded again: ${names.join(", ")}.`;
  const duePinsReminder = formatPostCompactionDuePinsReminder(duePreCompactionPins);
  return duePinsReminder ? `${base}\n\n${duePinsReminder}` : base;
}

/** Copy surfaces are user-facing contracts; exposed so tests can fence them. */
export const __testing = {
  skippedCompactionStatusText,
  completedCompactionStatusText,
};

function compactionStatusText(
  state: CompactionStatusState,
  reason?: string,
  loadedTools?: readonly string[],
  duePreCompactionPins?: readonly SessionPin[],
): string {
  switch (state) {
    case "requested":
      return "Conversation compaction was requested.";
    case "running":
      return "Conversation compaction is in progress.";
    case "completed":
      return completedCompactionStatusText(loadedTools, duePreCompactionPins);
    case "cancelled":
      return "Conversation compaction was cancelled.";
    case "failed":
      return "Conversation compaction failed.";
    case "skipped":
      return skippedCompactionStatusText(reason);
  }
}

function buildCompactionStatusEntry(params: CompactionStatusParams) {
  return {
    type: "compaction" as const,
    text: compactionStatusText(params.state, params.reason, params.loadedTools, params.duePreCompactionPins),
    severity:
      params.state === "failed" || (params.state === "skipped" && !isNeedlessCompactionSkip(params.reason))
        ? ("warn" as const)
        : ("info" as const),
    rollupKey: COMPACTION_STATUS_ROLLUP_KEY,
    modelContextLimit: 1,
    idempotencyKey: `compaction-status:${params.operationId}:${params.state}`,
    data: {
      source: "compaction",
      event: "status",
      state: params.state,
      operationId: params.operationId,
      ...(params.runId ? { runId: params.runId } : {}),
      ...(params.trigger ? { trigger: params.trigger } : {}),
      ...(params.reason ? { reason: params.reason } : {}),
      // Whether nothing needed compacting, on every skip: the chat says "not needed" only
      // for true, words false as a refusal, and an entry with neither predates the mark.
      ...(params.state === "skipped" ? { needless: isNeedlessCompactionSkip(params.reason) } : {}),
      ...(params.state === "requested" && params.request
        ? {
            requestSource: params.request.requestSource,
            requestedAt: params.request.requestedAt,
            ...(params.request.requestedBy ? { requestedBy: params.request.requestedBy } : {}),
            ...(params.request.requestSource === "auto" && params.request.autoCause
              ? { autoCause: params.request.autoCause }
              : {}),
          }
        : {}),
      ...(params.state === "completed" && params.duePreCompactionPins && params.duePreCompactionPins.length > 0
        ? { duePreCompactionPins: params.duePreCompactionPins.map((pin) => pin.id) }
        : {}),
      ...(params.state === "completed" && params.report ? params.report : {}),
    },
  };
}

export function appendCompactionStatusToLiveSession(
  params: CompactionStatusParams & {
    sessionManager: SessionManager;
    agent?: Agent;
  },
): AppendSystemEntryResult {
  return appendSystemEntryToSessionManager({
    sessionManager: params.sessionManager,
    ...(params.agent ? { agent: params.agent } : {}),
    ...buildCompactionStatusEntry(params),
  });
}

export function appendCompactionStatusToTranscript(
  params: CompactionStatusParams & {
    transcriptPath: string;
    /**
     * The session this transcript belongs to, so the live push names it instead
     * of sending every listener back to the session index to work it out from
     * the path. Must be the CANONICAL key -- see `sessionKey` on
     * `AppendSystemEntryToTranscriptParams`. Omitted, resolution is unchanged.
     */
    sessionKey?: string;
  },
): AppendSystemEntryResult {
  return appendSystemEntryToTranscript({
    transcriptPath: params.transcriptPath,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    ...buildCompactionStatusEntry(params),
  });
}

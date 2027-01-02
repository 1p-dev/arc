import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isToolsLoadContinuationInputProvenance } from "../../sessions/input-provenance.js";
import type { SessionInput } from "./types.js";

/**
 * How late a queued inter-session / teammate message is when it reaches its
 * target chat, shown in a banner on delivery and logged as
 * `evt=session-input-late` (T-7e2c9a14b5f3).
 *
 * On 2 Dec 2026 Moss's 11:34:11 send to roller d92f021b waited 2 h 29 min in
 * FIFO across two gateway restarts while 25+ newer sends from Moss steered
 * straight into the active run, then replayed at 14:04:03 as if new. Never
 * drop queued messages; from 60 s of age (or whenever a newer message from the
 * same sender was already delivered), open the delivered text with its send
 * time, age, whether it crossed a gateway restart, and — when overtaken —
 * `"superseded by <time> message"`.
 */

export const QUEUED_MESSAGE_LATE_AFTER_MS = 60_000;
export const SESSION_INPUT_LATE_EVENT = "session-input-late";

const log = createSubsystemLogger("session-input/queued-message");

export type QueuedMessageLateness = {
  sentAtMs: number;
  sentAtIso: string;
  ageMs: number;
  ageLabel: string;
  crossedRestart: boolean;
  superseded: boolean;
  supersededByAtMs?: number;
  supersededByIso?: string;
  fromSessionKey?: string;
};

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Whether `input` is a queued inter-session / incoming team-chat user message. */
export function isQueuedInterSessionUserInput(input: SessionInput): boolean {
  if (input.kind !== "user") {
    return false;
  }
  if (isToolsLoadContinuationInputProvenance(input.inputProvenance)) {
    return false;
  }
  return input.inputProvenance?.kind === "inter_session" || input.teamChat?.record.direction === "incoming";
}

/**
 * Canonical sender session key for a queued inter-session / incoming team-chat
 * user message, used for O(1) per-(target, sender) superseded watermarks.
 */
export function queuedMessageSenderKey(input: SessionInput): string | undefined {
  if (!isQueuedInterSessionUserInput(input) || input.kind !== "user") {
    return undefined;
  }
  const key =
    input.inputProvenance?.sourceSessionKey?.trim() ||
    input.teamChat?.record.fromSessionKey?.trim() ||
    input.inputProvenance?.remoteAuthor?.peerId?.trim();
  return key || undefined;
}

/** Human-readable age string: `"30 s"`, `"1 min"`, `"50 min"`, `"2 h 30 min"`, `"2 h"`. */
export function formatQueuedMessageAge(ageMs: number): string {
  const safeMs = Math.max(0, ageMs);
  if (safeMs < 60_000) {
    return `${Math.max(1, Math.round(safeMs / 1_000))} s`;
  }
  const totalMinutes = Math.round(safeMs / 60_000);
  if (totalMinutes < 60) {
    return `${totalMinutes} min`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
}

/**
 * The input as its target chat should receive it at `nowMs`: a delayed
 * (`>= 60 s`) or superseded queued inter-session message with a banner naming
 * send time, age, restart status, and any superseding delivery time; any other
 * input unchanged. Never mutates `input` or its `inputProvenance`.
 */
export function applyQueuedMessageLateness<T extends SessionInput>(params: {
  input: T;
  queuedAtMs: number;
  nowMs: number;
  processStartedAtMs?: number;
  supersededByAtMs?: number;
}): { input: T; late?: QueuedMessageLateness } {
  const { input } = params;
  if (!isQueuedInterSessionUserInput(input) || input.kind !== "user") {
    return { input };
  }
  const sentAtMs = finite(params.queuedAtMs);
  const nowMs = finite(params.nowMs);
  if (sentAtMs === undefined || sentAtMs <= 0 || nowMs === undefined || nowMs <= 0) {
    return { input };
  }
  const ageMs = Math.max(0, nowMs - sentAtMs);
  const supersededByAtMs = finite(params.supersededByAtMs);
  const superseded = supersededByAtMs !== undefined && supersededByAtMs > sentAtMs;
  if (ageMs < QUEUED_MESSAGE_LATE_AFTER_MS && !superseded) {
    return { input };
  }
  const processStartedAtMs = finite(params.processStartedAtMs);
  const crossedRestart = processStartedAtMs !== undefined && sentAtMs < processStartedAtMs;
  const sentAtIso = new Date(sentAtMs).toISOString();
  const ageLabel = formatQueuedMessageAge(ageMs);
  const supersededByIso = superseded ? new Date(supersededByAtMs).toISOString() : undefined;
  const fromSessionKey = queuedMessageSenderKey(input);
  const parts = [
    `sent ${sentAtIso} (${ageLabel} ago)`,
    crossedRestart ? "crossed gateway restart" : "no gateway restart",
    ...(supersededByIso ? [`superseded by ${supersededByIso} message`] : []),
  ];
  const banner = `[Delayed queued message: ${parts.join("; ")}. Verify it is still current before acting.]`;
  const late: QueuedMessageLateness = {
    sentAtMs,
    sentAtIso,
    ageMs,
    ageLabel,
    crossedRestart,
    superseded,
    ...(supersededByAtMs !== undefined && supersededByIso ? { supersededByAtMs, supersededByIso } : {}),
    ...(fromSessionKey ? { fromSessionKey } : {}),
  };
  return {
    input: { ...input, text: `${banner}\n\n${input.text}` },
    late,
  };
}

/** Earlier messages from one sender that waited when a later one was passed on: how many, and the oldest send time. */
export type EarlierMessagesWaiting = { count: number; oldestAtMs: number };

/**
 * The input with a line in front of its text saying how many earlier messages from its sender were still waiting when
 * it was passed on, and when the oldest was sent: a number and a time, never their text or why they wait. Anything that
 * is not a team message, or has none waiting, is unchanged.
 */
export function applyEarlierMessagesWaiting<T extends SessionInput>(input: T, waiting?: EarlierMessagesWaiting): T {
  if (!waiting || !isQueuedInterSessionUserInput(input) || input.kind !== "user") {
    return input;
  }
  const sentAtIso = new Date(waiting.oldestAtMs).toISOString();
  const line =
    waiting.count === 1
      ? `[Earlier message waiting: 1 earlier message from this sender (sent ${sentAtIso}) was still waiting when this one was passed on. If you haven't had it yet, it comes separately.]`
      : `[Earlier message waiting: ${waiting.count} earlier messages from this sender (the oldest sent ${sentAtIso}) were still waiting when this one was passed on. Any you haven't had yet come separately.]`;
  return { ...input, text: `${line}\n\n${input.text}` };
}

/** One info line per delayed/superseded queued message handed to its chat. Ids, timestamps and flags only. */
export function logQueuedMessageLate(params: {
  deliveryId: string;
  sessionKey: string;
  late: QueuedMessageLateness;
  logger?: { info?: (message: string) => void };
}): void {
  const { late } = params;
  const line =
    `evt=${SESSION_INPUT_LATE_EVENT} deliveryId=${params.deliveryId} sessionKey=${params.sessionKey} ` +
    `sentAt=${late.sentAtIso} ageMs=${late.ageMs} crossedRestart=${late.crossedRestart} ` +
    `superseded=${late.superseded}` +
    (late.supersededByIso ? ` supersededByAt=${late.supersededByIso}` : "") +
    (late.fromSessionKey ? ` fromSessionKey=${late.fromSessionKey}` : "");
  if (params.logger?.info) {
    params.logger.info(line);
  } else {
    log.info(line);
  }
}

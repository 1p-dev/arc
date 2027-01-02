/**
 * Interrupted-turn closure for the embedded runner.
 *
 * A trailing user-role leaf at run start means the previous run died before it
 * produced an assistant reply (runtime restart/crash), or the tail is forwarded
 * system entries appended between runs. The old repair branched the chain back
 * past the leaf, which silently removed the user's last message (and any
 * system entries) from the model's context -- the model then answered the next
 * prompt as if the interrupted message had never been sent (#orphaned-restart-
 * notice). Instead we keep the chain and, when a real (non-system) user
 * message is dangling, append an assistant-role closer: role ordering is
 * restored and the model is told the message may not have been acted on.
 *
 * Forwarded system entries (user-role with `playerOneSystem` metadata) are not
 * dangling turns -- they are designed to reach the model in transcript order,
 * and the wire turn validators (validateAnthropicTurns/validateGeminiTurns)
 * merge any consecutive user-role messages per provider.
 *
 * Neither are user messages appended without starting a run (user-role with
 * `playerOneAppendedWithoutRun`): no run ever took them as input, so no run can
 * have died owing them a reply. The streaming voice recorder produces a run of
 * them before every dictated turn -- see `sessions/appended-without-run.ts`.
 *
 * Nor are a realtime call's lines (user-role with `remoteLiveVoice`): the voice
 * model answers the caller itself, and the agent never takes those lines as a
 * run's input. The caller's line is written once its transcription finishes,
 * which is often after the voice model has begun its reply, so a request the
 * voice model passed on (`ask_agent`) started with the caller's line as the
 * leaf and was closed as interrupted when nothing had died (Wanda's call on
 * mai, 2026-11-16: five false notices in one call, each telling the agent the
 * last request "may not have been acted on").
 *
 * The closer says when the run was cut off, because it is written later, when
 * the next run starts, and a model given no time guessed one. That time is
 * taken from the transcript when a gateway-restart entry recorded it. When
 * nothing did, the closer says so and gives the time it was written instead.
 */

import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { LEGACY_TRANSCRIPT_KEYS } from "../../../canon/legacy-names.js";
import type { GatewayInterruptionFacts } from "../../../gateway/active-runs.js";
import { cardDataOf } from "../../../gateway/answer-failed/stored-card.js";
import { buildGatewayInjectedAssistantMessage } from "../../../gateway/server-methods/chat-transcript-inject.js";
import { isAppendedWithoutRunMessage } from "../../../sessions/appended-without-run.js";
import { readClientMessageId } from "../../../sessions/client-message-id.js";
import { isScheduledTaskPost } from "../../../sessions/scheduled-task-post.js";
import { normalizeSystemEntryMeta } from "../../../sessions/system-entry.js";
import { REMOTE_LIVE_VOICE_FIELD } from "../../../voice/remote-live-voice.js";
import { buildAbortNoticeSystemMeta, INTERRUPTED_TURN_ROLLUP_KEY } from "../../abort-notice.js";
import { formatAgentRequestTime } from "../../current-time.js";

export type InterruptedTurnSessionManager = Pick<SessionManager, "getLeafEntry" | "getEntry" | "appendMessage">;

// The two facts read off a gateway-restart entry, named through their owner's
// type so a rename there fails the type-check here.
const INTERRUPTED_AT_FIELD = "interruptedAt" satisfies keyof GatewayInterruptionFacts;
const INTERRUPTED_BY_FIELD = "interruptedBy" satisfies keyof GatewayInterruptionFacts;

/**
 * When a gateway-restart entry says the run was cut off, if the entry was
 * written by the side that saw it happen. Only that side sets `interruptedBy`
 * (`noteGatewayInterruptedRun`, on the abort path). The boot sweep's entry
 * leaves it out, and its `interruptedAt` falls back to the run's start after a
 * crash, which is not when the run ended.
 */
function readObservedInterruptedAt(data: Record<string, unknown> | undefined): number | undefined {
  const at = data?.[INTERRUPTED_AT_FIELD];
  if (typeof data?.[INTERRUPTED_BY_FIELD] !== "string" || typeof at !== "number") {
    return undefined;
  }
  // A stored row is outside the process: a time `Date` cannot hold is ignored.
  return Number.isNaN(new Date(at).getTime()) ? undefined : at;
}

/**
 * The closer's text, which the model reads. Times arrive already formatted the
 * way the per-turn time line is (`formatAgentRequestTime`).
 */
export function buildInterruptedTurnCloserText(params: {
  /** A gateway-restart entry sits between the unanswered message and the closer. */
  restarted: boolean;
  /** When the run was cut off. Absent when nothing recorded it. */
  interruptedAt?: string;
  /** When the closer is written. */
  closedAt: string;
}): string {
  const cause = params.restarted
    ? "the gateway restarted before the previous run replied"
    : "the previous run ended before it replied, for example because the gateway restarted";
  const head = params.interruptedAt
    ? `Response interrupted at ${params.interruptedAt}: ${cause}.`
    : `Response interrupted: ${cause}. The time it was cut off was not recorded; ` +
      `this notice was written at ${params.closedAt}, when the next run started.`;
  return (
    `[${head} The user message above may not have been acted on. ` +
    "Check whether its request was completed, and finish anything still outstanding.]"
  );
}

/**
 * Append an assistant-role closer when the session leaf is an unanswered real
 * user message. Walks past the rows that legitimately sit on the chain between
 * turns -- forwarded system entries, messages appended without starting a run,
 * and a scheduled task's post, which answers nobody -- to find out whether a
 * real user turn is dangling.
 * Returns true when a closer was appended -- the caller must rebuild its
 * in-memory context from the session manager.
 *
 * `resolveTimeZone` gives the zone the closer's times are printed in
 * (`operatorTimeZoneForTurn`); without one they are UTC. It is called only when
 * a closer is written.
 */
/** A realtime call's line as the transcript keeps it: it carries the call's record (`voice/remote-live-voice.ts`). */
function isRealtimeCallLine(message: Record<string, unknown>): boolean {
  const record = message[REMOTE_LIVE_VOICE_FIELD];
  return typeof record === "object" && record !== null;
}

export function shouldCloseInterruptedTurnForAttempt(params: {
  resumeFailedTurn?: boolean;
  compactOnly?: unknown;
  inputSystemEntry?: { type?: string };
}): boolean {
  return !params.resumeFailedTurn && !params.compactOnly && params.inputSystemEntry?.type !== "pre-compaction-check";
}

export function closeInterruptedTurnIfNeeded(
  sessionManager: InterruptedTurnSessionManager,
  options: { now?: number; resolveTimeZone?: () => string | undefined } = {},
): boolean {
  let hasDanglingUserTurn = false;
  let restarted = false;
  // The request keys of the refusal cards met on the way back: each answers the message that carries its key.
  const refused = new Set<unknown>();
  let interruptedAt: number | undefined;
  let cursor = sessionManager.getLeafEntry();
  while (cursor?.type === "message" && (cursor.message.role === "user" || isScheduledTaskPost(cursor.message))) {
    const message = cursor.message as unknown as Record<string, unknown>;
    if (cursor.message.role !== "user") {
      cursor = cursor.parentId ? sessionManager.getEntry(cursor.parentId) : undefined;
      continue;
    }
    // An older build's row carries the metadata under the old key.
    const systemMeta = normalizeSystemEntryMeta(message.playerOneSystem ?? message[LEGACY_TRANSCRIPT_KEYS.system]);
    if (!systemMeta && !isAppendedWithoutRunMessage(message) && !isRealtimeCallLine(message)) {
      // Refused with a card that says nothing ran: the card answered it.
      const answered = [message.idempotencyKey, readClientMessageId(message)].some((key) => refused.has(key));
      if (!answered) {
        hasDanglingUserTurn = true;
        break;
      }
    }
    if (systemMeta?.type === "gateway-restart") {
      restarted = true;
      // The walk runs backwards, so the entry nearest the unanswered message,
      // the first interruption after it, is read last and wins.
      interruptedAt = readObservedInterruptedAt(systemMeta.data) ?? interruptedAt;
    } else if (!restarted && cardDataOf(message)?.mayHaveActed === false) {
      const runId = systemMeta?.data?.runId;
      if (typeof runId === "string") {
        refused.add(runId);
      }
    }
    cursor = cursor.parentId ? sessionManager.getEntry(cursor.parentId) : undefined;
  }
  if (!hasDanglingUserTurn) {
    return false;
  }
  const now = options.now ?? Date.now();
  const timeZone = options.resolveTimeZone?.();
  sessionManager.appendMessage(
    buildGatewayInjectedAssistantMessage({
      message: buildInterruptedTurnCloserText({
        restarted,
        ...(interruptedAt !== undefined ? { interruptedAt: formatAgentRequestTime(interruptedAt, timeZone) } : {}),
        closedAt: formatAgentRequestTime(now, timeZone),
      }),
      now,
      system: buildAbortNoticeSystemMeta({
        reason: restarted ? "gateway_restart" : "run_ended",
        severity: "warn",
        ...(interruptedAt !== undefined ? { interruptedAt } : {}),
        rollupKey: INTERRUPTED_TURN_ROLLUP_KEY,
      }),
    }) as Parameters<InterruptedTurnSessionManager["appendMessage"]>[0],
  );
  return true;
}

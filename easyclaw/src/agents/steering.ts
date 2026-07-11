import { generateSecureUuid } from "../infra/secure-random.js";
import {
  steerCustomEmbeddedPiMessage,
  steerUserEmbeddedPiMessage,
} from "./pi-embedded-runner/runs.js";
import { registerPendingMidTurnSteer } from "./steering-pending.js";

/**
 * First-class mid-turn steering: inject text into an ACTIVE embedded run at
 * the next tool-call seam (pi drains steered messages after the current
 * turn's tool calls finish, immediately before the next LLM call).
 *
 * Two delivery shapes:
 *
 * - source "user": a VISIBLE user-role steer. pi persists it at the drain
 *   seam through the run's own session writer, so the transcript shows the
 *   message at the position it actually entered the context. The bracketed
 *   mid-turn marker is AI-facing only -- chat display strips it
 *   (shared/chat-envelope.ts recognizes the "Mid-turn" header). Drain/lost
 *   callbacks let the send surface flip its "queued" UI the moment the
 *   message lands (see steering-pending.ts).
 * - source "runtime": a HIDDEN custom message (internal events such as
 *   subagent completion announces). The model receives it (pi converts role
 *   "custom" to a user message) but the transcript parser skips
 *   custom_message records, so it never renders.
 */

export type MidTurnSteerSource = "user" | "runtime";

export const MID_TURN_CUSTOM_TYPE = "openclaw.mid_turn_message";

export const MID_TURN_USER_HEADER =
  "[Mid-turn message — the user sent this while you were working; it was injected into your current run, not a new turn. Address it as you continue.]";

export const MID_TURN_RUNTIME_HEADER =
  "[Mid-turn runtime event — injected into your current run while you were working, not a new turn. Fold it into your current work.]";

export function formatMidTurnSteerText(text: string, source: MidTurnSteerSource = "user"): string {
  const header = source === "runtime" ? MID_TURN_RUNTIME_HEADER : MID_TURN_USER_HEADER;
  return `${header}\n\n${text}`;
}

/**
 * Inject `text` into the session's active run as a mid-turn message. Returns
 * false when there is no streaming, non-compacting run; callers keep their
 * own fallback (typically the followup queue).
 *
 * For source "user", `onDrained` fires when pi injects the message at the
 * next tool-call seam, and `onLost` fires if the run ends before that seam
 * (the caller MUST requeue the message then -- pi's steering queue dies with
 * the run).
 */
export function steerIntoActiveRun(
  sessionId: string,
  text: string,
  opts?: {
    source?: MidTurnSteerSource;
    steerId?: string;
    onDrained?: () => void | Promise<void>;
    onLost?: () => void | Promise<void>;
  },
): boolean {
  const source = opts?.source ?? "user";
  if (source === "runtime") {
    return steerCustomEmbeddedPiMessage(sessionId, {
      customType: MID_TURN_CUSTOM_TYPE,
      content: formatMidTurnSteerText(text, source),
      display: false,
      details: { source },
    });
  }
  const steerId = opts?.steerId ?? generateSecureUuid();
  const ref = steerUserEmbeddedPiMessage(sessionId, formatMidTurnSteerText(text, source));
  if (!ref) {
    return false;
  }
  // The steer push is synchronous and drain events arrive via pi's async
  // event loop, so registering here (same tick) cannot race the drain.
  registerPendingMidTurnSteer({
    steerId,
    sessionId,
    ref,
    onDrained: opts?.onDrained,
    onLost: opts?.onLost,
  });
  return true;
}

/** Standing system-prompt guidance explaining the mid-turn injection. */
export function buildMidTurnSteeringPromptSection(): string[] {
  return [
    "## Mid-turn messages",
    'New input can be injected into your run while you work, between tool calls. It arrives as a user message beginning with "[Mid-turn message" (or "[Mid-turn runtime event" for system events). It did not start a new turn: address it as you continue, adjust course if it asks you to, and cover it in your final reply. Do not treat it as part of the original request, and do not restart completed work because of it. The bracketed marker is not shown to the user, so refer to what they said naturally.',
  ];
}

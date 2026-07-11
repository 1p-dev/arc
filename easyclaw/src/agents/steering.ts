import { steerCustomEmbeddedPiMessage } from "./pi-embedded-runner/runs.js";

/**
 * First-class mid-turn steering: inject text into an ACTIVE embedded run at
 * the next tool-call seam (pi drains steered messages after the current
 * turn's tool calls finish, immediately before the next LLM call).
 *
 * The injection is delivered as a HIDDEN custom message: the model receives it
 * (pi converts role "custom" to a user message) but the transcript parser
 * skips `custom_message` records, so it never renders as a duplicate or leaks
 * the AI-facing marker into the human transcript. The user's own message is
 * shown normally via the inbound-turn persistence; the standing prompt section
 * (buildMidTurnSteeringPromptSection) tells the model what the marker means.
 */

export type MidTurnSteerSource = "user" | "runtime";

const MID_TURN_CUSTOM_TYPE = "openclaw.mid_turn_message";

export const MID_TURN_USER_HEADER =
  "[Mid-turn message — the user sent this while you were working; it was injected into your current run, not a new turn. Address it as you continue.]";

export const MID_TURN_RUNTIME_HEADER =
  "[Mid-turn runtime event — injected into your current run while you were working, not a new turn. Fold it into your current work.]";

export function formatMidTurnSteerText(text: string, source: MidTurnSteerSource = "user"): string {
  const header = source === "runtime" ? MID_TURN_RUNTIME_HEADER : MID_TURN_USER_HEADER;
  return `${header}\n\n${text}`;
}

/**
 * Inject `text` into the session's active run as a hidden mid-turn message.
 * Returns false when there is no streaming, non-compacting run; callers keep
 * their own fallback (typically the followup queue).
 */
export function steerIntoActiveRun(
  sessionId: string,
  text: string,
  opts?: { source?: MidTurnSteerSource },
): boolean {
  const source = opts?.source ?? "user";
  return steerCustomEmbeddedPiMessage(sessionId, {
    customType: MID_TURN_CUSTOM_TYPE,
    content: formatMidTurnSteerText(text, source),
    display: false,
    details: { source },
  });
}

/** Standing system-prompt guidance explaining the mid-turn injection. */
export function buildMidTurnSteeringPromptSection(): string[] {
  return [
    "## Mid-turn messages",
    'New input can be injected into your run while you work, between tool calls. It arrives as a user message beginning with "[Mid-turn message" (or "[Mid-turn runtime event" for system events). It did not start a new turn: address it as you continue, adjust course if it asks you to, and cover it in your final reply. Do not treat it as part of the original request, and do not restart completed work because of it. These marker lines are not shown in the human transcript, and the user still sees their own original message there, so refer to what they said naturally.',
  ];
}

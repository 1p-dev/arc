// Hidden kickoff: a reusable primitive for "the agent opens the conversation
// itself".
//
// A hidden kickoff is a one-shot message that triggers an agent's first turn on
// a fresh (empty) session WITHOUT showing as a user bubble. It is built on the
// platform's existing synthetic-message convention: a `[[oc:<kind>]]` prefix
// (see SYNTHETIC_USER_MESSAGE_PREFIXES in easyclaw/src/sessions/operator-engagement.ts).
// That prefix is already recognised everywhere a synthetic turn must be ignored
// -- session-index title/preview (isSyntheticRuntimeText), the gateway title
// extractor (SYNTHETIC_USER_TEXT_RE), and operator-engagement detection -- so we
// only add the chat-transcript hide on the UI side here. Pair it with a fixed
// session key when you also want reload-stability.
//
// Usage: pass `hiddenKickoffAutoSend("<trigger text>")` as `autoSendMessage` to
// ChatArtifactWorkspace. The agent receives "<prefix> <trigger text>" and
// replies; the user only ever sees the reply.
//
// Server-side this prefix must also be registered in
// SYNTHETIC_USER_MESSAGE_PREFIXES so engagement detection ignores it.

export const HIDDEN_KICKOFF_PREFIX = "[[oc:hidden-kickoff]]";

/** Prefix trigger text with the hidden-kickoff marker. */
export function withHiddenKickoff(text: string): string {
  return `${HIDDEN_KICKOFF_PREFIX} ${text}`;
}

/** True if a message is a hidden kickoff (must never be shown to the user). */
export function isHiddenKickoffMessage(text: string): boolean {
  return text.trimStart().startsWith(HIDDEN_KICKOFF_PREFIX);
}

/**
 * Build an AutoSendMessageConfig for a hidden, fire-once-on-empty kickoff:
 * suppresses the optimistic bubble, fires only on an empty session (so a reload
 * resumes instead of re-triggering), and carries the synthetic prefix so it
 * stays hidden and is never counted as operator input.
 */
export function hiddenKickoffAutoSend(text: string) {
  return {
    text: withHiddenKickoff(text),
    suppressPreview: true,
    onlyWhenEmpty: true,
  };
}

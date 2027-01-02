/**
 * What a harness session whose own stored session could not be resumed says: it is held, never started fresh (Frank,
 * 25 Nov 2026: "we need the tool to fail and let you know if that happens, stop the coder and we resume it properly on
 * its original session"). A restart's resume on mai that morning found the harness's computer not connected, fell back
 * to a fresh session, and the next message ran on it: the coder lost its whole conversation while Arc said it was kept.
 *
 * So a resume that fails, for any reason (its computer away, its adapter not starting, the adapter not holding the
 * session), fails the turn with this, and the stored session id stays as it was: the next message resumes the same
 * session once the cause is gone. A new session is only ever started for a chat with no session of its own yet; to
 * start one over on purpose, a new chat is started with the agent.
 */

import { AcpRuntimeError } from "./errors.js";

/** How a held session's failure starts, so a relay that passes it on adds no line of its own about what is kept. */
export const RESUME_HELD_LEAD = "This chat's own harness session could not be resumed";

/** Pure. The failure a held session reports, from what stopped its resume. */
export function resumeHeldMessage(reason: string): string {
  const why = reason.trim().replace(/\.+$/, "");
  return (
    `${RESUME_HELD_LEAD}${why ? `: ${why}` : ""}. ` +
    "It is held: nothing was started fresh, and its session is kept, so a message sent once that is fixed resumes the " +
    "same session with all its work. To start it over on purpose, start a new chat with the agent."
  );
}

/** The error a held session's turn fails with: a session start that failed, worded as held. */
export function resumeHeldError(error: unknown): AcpRuntimeError {
  const reason = error instanceof Error ? error.message : String(error);
  const refused = error instanceof AcpRuntimeError ? error : undefined;
  return new AcpRuntimeError("ACP_SESSION_INIT_FAILED", resumeHeldMessage(reason), {
    cause: error,
    ...(refused?.limitText ? { limitText: refused.limitText } : {}),
    ...(refused?.knownRefusal ? { knownRefusal: true as const } : {}),
    ...(refused?.failoverReason ? { failoverReason: refused.failoverReason } : {}),
  });
}

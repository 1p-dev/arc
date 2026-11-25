/**
 * What a `teammate` send tells its sender about a session that is stopped (A-1125-42). The message is written to the
 * session, but a halt on its row keeps it from running until a message from its lead or the operator starts a turn
 * (`liftsHalt`). A send from anyone else was answered "accepted", and the session's turn then failed with nobody told
 * (25 Nov 2026: Mai's ping to a session she had stopped). A send that lifts the halt itself says nothing more.
 */

import { liftsHalt } from "../../gateway/session-lifecycle-state.js";
import { resumeSentence, sessionStopOf } from "../../sessions/session-stopped.js";

type StoppedEntry = Parameters<typeof liftsHalt>[0]["entry"] & { haltedAt?: number };

/** Pure. The fields the send's result carries for a stopped target its sender cannot resume; none otherwise. */
export function stoppedTargetFields(params: {
  entry: StoppedEntry | null | undefined;
  fromSessionKey: string | undefined;
  senderHalted: boolean;
}): { sessionStopped: true; sessionStoppedNote: string } | undefined {
  const stop = sessionStopOf(params.entry);
  if (!stop) {
    return undefined;
  }
  const from = params.fromSessionKey?.trim();
  if (from && liftsHalt({ entry: params.entry, from: { sessionKey: from }, senderHalted: params.senderHalted })) {
    return undefined;
  }
  return {
    sessionStopped: true,
    sessionStoppedNote:
      `The session is stopped: it got your message, but it will not run until it is resumed. ${resumeSentence(stop)}`,
  };
}

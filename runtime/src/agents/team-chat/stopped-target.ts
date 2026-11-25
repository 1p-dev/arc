/**
 * What a `teammate` send tells its sender about a session that is stopped (A-1125-42). The message is written to the
 * session, but a halt on its row keeps it from running until a message from its lead or the operator starts a turn
 * (`liftsHalt`). A send from anyone else was answered "accepted", and the session's turn then failed with nobody told
 * (25 Nov 2026: Mai's ping to a session she had stopped). A send that lifts the halt itself says nothing more.
 *
 * Since A-1125-49 such a message wakes nothing: it is kept on the halted row and given to the session when its lead or
 * the operator resumes it (`session-input/resumed-inputs.ts`), up to the row's cap; past it, it is not kept, and the
 * sender is told that instead (`messageKept: false`).
 */

import { liftsHalt } from "../../gateway/session-lifecycle-state.js";
import { type HaltedInput, keepsWhole, MAX_HALTED_INPUTS } from "../halted-inputs.js";
import { resumeSentence, sessionStopOf } from "../../sessions/session-stopped.js";

type StoppedEntry = Parameters<typeof liftsHalt>[0]["entry"] & { haltedAt?: number; haltedInputs?: HaltedInput[] };

/** Pure. The fields the send's result carries for a stopped target its sender cannot resume; none otherwise. */
export function stoppedTargetFields(params: {
  entry: StoppedEntry | null | undefined;
  fromSessionKey: string | undefined;
  senderHalted: boolean;
  /** The message's length, for whether the halted row keeps it whole. */
  messageChars: number;
  /** The message's reply id: the queue may have held it on the row already, before this read. */
  replyId?: string;
}): { sessionStopped: true; sessionStoppedNote: string; messageKept: boolean } | undefined {
  const stop = sessionStopOf(params.entry);
  if (!stop) {
    return undefined;
  }
  const from = params.fromSessionKey?.trim();
  if (from && liftsHalt({ entry: params.entry, from: { sessionKey: from }, senderHalted: params.senderHalted })) {
    return undefined;
  }
  const resume = resumeSentence(stop);
  const held = params.entry?.haltedInputs ?? [];
  const already = params.replyId
    ? held.find((item) => item.input?.teamChat?.record?.replyId === params.replyId)
    : undefined;
  if (!already && !keepsWhole(held, params.messageChars)) {
    return {
      sessionStopped: true,
      messageKept: false,
      sessionStoppedNote:
        `The session is stopped, and your message was not kept: it already holds as many messages as it keeps ` +
        `(${MAX_HALTED_INPUTS}), or yours is too long to keep. It wakes nothing. ${resume} Send it again after that.`,
    };
  }
  return {
    sessionStopped: true,
    messageKept: true,
    sessionStoppedNote:
      `The session is stopped: your message is kept, and it wakes nothing. It is given to the session when it is ` +
      `resumed, after the message that resumes it. ${resume}`,
  };
}

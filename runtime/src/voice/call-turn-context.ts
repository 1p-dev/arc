/**
 * The turn a live voice call is, for the accounts it may use (T-1207, "Other people's use covers side calls"). Who
 * started the call and who speaks on it decide its origin (`voiceAskOrigin`), and the turn's context is read from that
 * origin by the one reader (`turnUseContext`), with the chat's pass-on mark (`withSessionPassOnMark`), as the call's own
 * requests are judged. A call nothing records is judged an unknown turn (outside).
 */

import { withSessionPassOnMark } from "../agents/tools/policy/inside-session.js";
import { withTurnPool } from "../agents/turn-use-context-of-run.js";
import { type MessageOrigin, moreOutsideOrigin } from "../sessions/message-origin.js";
import { type TurnUseContext, turnUseContext, UNKNOWN_TURN_USE_CONTEXT } from "../sessions/turn-use-context.js";
import type { VoiceSessionRecord } from "./sessions.js";
import { TELEPHONY_TRANSPORT } from "./telephony/entries.js";

/**
 * Pure. The origin a Fast voice request's turn carries (T-inside-rule, item 23): the more outside of who started the
 * call and who speaks on it. A phone leg is a contact's, the operator's own number included; any other speaker is the
 * call's starter. A call whose starter nothing recorded is `api`, outside: the turn never continues the chat's last
 * turn's origin, which in the operator's own chat is theirs.
 */
export function voiceAskOrigin(call: Pick<VoiceSessionRecord, "startedByOrigin" | "transport">): MessageOrigin {
  const starter = call.startedByOrigin ?? "api";
  const speaker: MessageOrigin = call.transport === TELEPHONY_TRANSPORT ? "phone" : starter;
  return moreOutsideOrigin(starter, speaker) ?? "api";
}

/** The turn a call is: its origin (`voiceAskOrigin`) in its chat. No call: an unknown turn (outside). */
export function voiceCallTurnContext(
  call: Pick<VoiceSessionRecord, "startedByOrigin" | "transport" | "sessionKey"> | undefined,
): TurnUseContext {
  if (!call) {
    return { ...UNKNOWN_TURN_USE_CONTEXT };
  }
  return withTurnPool(
    turnUseContext(withSessionPassOnMark({ origin: voiceAskOrigin(call), passedOn: true }, call.sessionKey)),
    call.sessionKey,
  );
}

/** Pure. Each flag the stricter of the two: a reconnect, or a start the caller and the call both judge, never widens. */
export function stricterTurnUseContext(a: TurnUseContext, b: TurnUseContext): TurnUseContext {
  const poolId = a.poolId ?? b.poolId;
  return { unattended: a.unattended || b.unattended, outside: a.outside || b.outside, ...(poolId ? { poolId } : {}) };
}

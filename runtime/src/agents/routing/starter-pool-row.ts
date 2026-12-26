/**
 * The pool a chat passes on to a helper it starts, as the row every start reads it from.
 *
 * A call on a self-hosted phone line (the voice-call plugin) pays from the pool the operator named for the line or for
 * the project the call's chat is in, settled as the call connects, and the caller's chat doesn't store that pool. A
 * helper started while a reply runs on such a call takes the pool over as inherited from the operator's choice, so the
 * work a call starts is paid by the call's pool too, also when the project's pools change meanwhile. At any other time,
 * and for any other chat, the chat's own row decides.
 */

import { phoneLineCallPool } from "../../voice/phone-line-calls.js";
import type { SessionRowPoolFields } from "./session-pool-rule.js";

export type StarterPoolRow = SessionRowPoolFields & { poolCoversChildren?: boolean };

/** The starter's own row, or during a phone line's call the line's pool in its place. */
export function starterPoolRow(params: {
  sessionKey: string;
  row: StarterPoolRow | null | undefined;
}): StarterPoolRow | undefined {
  const linePoolId = phoneLineCallPool(params.sessionKey);
  return linePoolId
    ? { poolId: linePoolId, poolAssignedBy: "inherited", poolInheritedFromOperator: true }
    : (params.row ?? undefined);
}

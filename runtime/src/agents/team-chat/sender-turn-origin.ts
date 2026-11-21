import { narrowStatedOrigin, originStamp, type TurnOrigin } from "../../sessions/message-origin.js";
import { noticeOriginForSession } from "../../sessions/session-origin.js";
import type { OperatorDeviceTurn } from "../tools/policy/operator-devices.js";
import { readRunTurnOrigin } from "../turn-origin.js";

/**
 * Where a sending turn came from: every message it sends carries it, and a
 * session it starts keeps it for good, so a local agent it reaches is judged as
 * that turn is. A send made outside a known turn (a job tool's, through the
 * plugin runtime) carries the sending session's own origin, as a runtime
 * notice does. An origin the caller states is narrowed by the one its run
 * holds; with no run, the stated one stands (a harness's session MCP states
 * the origin its current turn recorded).
 */
export function resolveSenderTurnOrigin(options: {
  agentSessionKey?: string;
  runId?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
}): TurnOrigin {
  const senderRunId = options.operatorDeviceTurn?.runId ?? options.runId;
  const held: TurnOrigin = senderRunId
    ? readRunTurnOrigin(senderRunId)
    : { ...originStamp(noticeOriginForSession(options.agentSessionKey)), passedOn: true };
  const stated = options.operatorDeviceTurn?.origin;
  if (!stated) {
    return held;
  }
  return senderRunId ? narrowStatedOrigin(stated, held) : stated;
}

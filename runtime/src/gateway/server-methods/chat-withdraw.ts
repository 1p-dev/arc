/**
 * Taking back a webchat message `chat.send` accepted while a turn was running
 * (#20): the person's Remove on a delivering row of the composer's queue.
 *
 * Such a message is in one of three places, and each has its own claim:
 *
 * - On the running pi run's steering queue, waiting for the next tool-call
 *   seam (`steering.ts` `steerIntoActiveRun`). pi's drain there is the moment
 *   the model gets it, and the last moment it can be withdrawn
 *   (`withdrawMidTurnSteer`, `run/unsteer.ts`).
 * - On the session's follow-up queue, as a turn of its own: the run refused
 *   the steer, or ended before its seam and requeued it. The follow-up runner
 *   marks it started when the turn begins (`cancelPendingFollowupRuns`).
 * - In neither, because it was read, its own turn has started, or the gateway
 *   is still preparing it.
 *
 * Both claims are taken in one synchronous step, so a message is never both
 * withdrawn and read, or withdrawn and started. A withdrawn message ends its
 * `chat.send` dispatch as cancelled (`agent-runner.ts`), which records it as
 * such and tells the client; nothing of it is written.
 */
import { wasMidTurnSteerRead } from "../../agents/steering-pending.js";
import { withdrawMidTurnSteer } from "../../agents/steering.js";
import { loadSessionEntry } from "../session-utils.js";
import { cancelAuthorizedPendingChatFollowups, canRequesterAbortChatRun, type ChatAbortRequester } from "./chat.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * The answer to the person's Remove. Not cancelled:
 *
 * - `read`: the running turn has read it; it cannot be taken back.
 * - `stopping`: the turn holding it is stopping, and it comes back to the
 *   client's paused queue when the turn has stopped.
 * - `started`: it is not on either queue: its own turn has begun, or the
 *   gateway is still preparing it.
 * - `unavailable`: the run could not say, so nothing was removed.
 * - `missing`: no message of that id is in flight in this chat.
 */
export type ChatSendWithdrawal =
  | { cancelled: true }
  | { cancelled: false; reason: "read" | "stopping" | "started" | "unavailable" | "missing" };

export function withdrawChatSendMessage(params: {
  context: GatewayRequestContext;
  /** The chat's key as the client sent it, which is the key its run was registered under. */
  sessionKey: string;
  /** The message's idempotency key: its `chat.send` run id and its steer id. */
  runId: string;
  requester: ChatAbortRequester;
}): ChatSendWithdrawal | "unauthorized" {
  const { context, sessionKey, runId } = params;
  const active = context.chatAbortControllers.get(runId);
  if (!active || active.sessionKey !== sessionKey) {
    // A drained steer settles its dispatch, so its run can be gone a moment
    // before the client sees the drained record. Only asked, never withdrawn:
    // without the run there is no owner to check the requester against.
    return { cancelled: false, reason: wasMidTurnSteerRead(runId) ? "read" : "missing" };
  }
  // The same owner a Stop of this run would need: the device or connection
  // that sent it, or an admin.
  if (!canRequesterAbortChatRun(active, params.requester)) {
    return "unauthorized";
  }
  const steer = withdrawMidTurnSteer(runId);
  if (steer === "withdrawn") {
    return { cancelled: true };
  }
  if (steer !== "unknown") {
    return { cancelled: false, reason: steer };
  }
  const cancelled = cancelAuthorizedPendingChatFollowups({
    context,
    queueKey: loadSessionEntry(sessionKey).canonicalKey,
    sessionKey,
    runIds: new Set([runId]),
    disposition: "cancelled",
  });
  return cancelled.length > 0 ? { cancelled: true } : { cancelled: false, reason: "started" };
}

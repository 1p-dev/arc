/**
 * The turn a queued message's recordings are transcribed in. The queue transcribes them before the message's own turn
 * starts, so what that turn will take from the queued row is read from the row here: whose message it is, and the
 * account pool picked for a chat that is not stored with it yet.
 */
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import { readTurnUseContextOfRun } from "../turn-use-context-of-run.js";
import {
  hasTrustedOwnerTurnAuthorization,
  hasTrustedPoolOverrideAuthorization,
  hasTrustedSteerProvenance,
  requestsSessionPoolOverride,
  type QueuedSessionInput,
} from "./types.js";

/**
 * The pool picked with an owner's row. A pool asked for without the gateway's stamp that the owner picked it is refused
 * here in the words of the `agent` RPC, which refuses the message's own turn: nobody pays to transcribe a note that
 * cannot run.
 */
function pickedPoolOf(payload: QueuedSessionInput["payload"]): string | undefined {
  const { input } = payload;
  if (input.kind !== "user" || !requestsSessionPoolOverride(input)) {
    return undefined;
  }
  if (!hasTrustedPoolOverrideAuthorization(payload)) {
    throw new Error("account pool overrides are not authorized for this caller.");
  }
  const poolId = input.sessionOverrides?.poolId;
  return typeof poolId === "string" ? poolId : undefined;
}

/**
 * A composer row with the owner's stamp (`steerProvenance`, written only for the owner's own connection) is the owner's
 * turn, on the pool picked with it, else the chat's own. Any other row is judged by what it states, on the chat's pool.
 * Throws for an owner's row whose pool may not apply (`pickedPoolOf`).
 */
export function readRecordingTurnUseContext(
  item: Pick<QueuedSessionInput, "sessionKey" | "composerItem" | "payload">,
): TurnUseContext {
  const { payload } = item;
  const ownerStamp =
    item.composerItem === true && hasTrustedSteerProvenance(payload) ? payload.steerProvenance : undefined;
  const inputProvenance = ownerStamp ?? (payload.input.kind === "user" ? payload.input.inputProvenance : undefined);
  const poolId = ownerStamp ? pickedPoolOf(payload) : undefined;
  return readTurnUseContextOfRun({
    sessionKey: item.sessionKey,
    ...(inputProvenance ? { inputProvenance } : {}),
    senderIsOwner: hasTrustedOwnerTurnAuthorization(payload),
    ...(payload.delivery?.channel ? { messageChannel: payload.delivery.channel } : {}),
    trigger: "user",
    ...(poolId ? { poolId } : {}),
  });
}

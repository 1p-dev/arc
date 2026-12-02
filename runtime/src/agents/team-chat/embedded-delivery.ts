/**
 * What a `teammate` / `teammate_send` call tells its sender when an embedded target's running turn cannot take the
 * message mid-turn (T-7e2c9a14b5f3, D-1202-teammate-queued-result-lines-cleared.md): instead of returning plain
 * "accepted" while the row waits in FIFO behind the running turn, the result says it is queued behind a running turn
 * and why (`origin_mismatch` or `busy`).
 */

import { isGatewayDraining } from "../../process/command-queue.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { findActiveEmbeddedRunForChat, getEmbeddedSteerOutlook } from "../pi-embedded-runner/runs.js";
import { steerInputIsOutside } from "../steering.js";
import type { QueuedDeliveryReason } from "./harness-delivery.js";

export type EmbeddedQueuedFields = {
  queuedBehindTurn: true;
  queuedReason: QueuedDeliveryReason;
  queuedNote: string;
};

/** Pure. The cleared fields for an embedded send queued behind a running turn. */
export function embeddedDeliveryFields(reason: QueuedDeliveryReason): EmbeddedQueuedFields {
  return reason === "origin_mismatch"
    ? {
        queuedBehindTurn: true,
        queuedReason: "origin_mismatch",
        queuedNote:
          "The target has a running turn with a different origin, so your message did not join it. It is queued for a turn of its own once the running turn ends.",
      }
    : {
        queuedBehindTurn: true,
        queuedReason: "busy",
        queuedNote:
          "The target has a running turn that cannot take mid-turn input right now. Your message is queued behind it until the turn can take it or ends.",
      };
}

/**
 * Read-only outlook for an embedded target of a teammate send. Returns `origin_mismatch` or `busy` when the target has
 * an active embedded run that will not take this message mid-turn (or the gateway is draining), and `undefined` when
 * the target is idle or its running turn will take the steer.
 */
export function embeddedDeliveryOutlook(params: {
  sessionKey: string;
  sessionId?: string;
  inputProvenance?: InputProvenance;
}): QueuedDeliveryReason | undefined {
  const targetSessionId = params.sessionId?.trim() || findActiveEmbeddedRunForChat([params.sessionKey])?.sessionId;
  if (!targetSessionId) {
    return undefined;
  }
  const outside = steerInputIsOutside("inter_session", params.inputProvenance);
  const outlook = getEmbeddedSteerOutlook(targetSessionId, {
    sessionKey: params.sessionKey,
    ...(outside ? { outsideMessage: true } : { insideMessage: true }),
  });
  if (!outlook) {
    return undefined;
  }
  if (outlook.state === "queued") {
    return outlook.reason;
  }
  return isGatewayDraining() ? "busy" : undefined;
}

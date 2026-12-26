/**
 * What a `teammate` / `teammate_send` call tells its sender when an embedded target's running turn cannot take the
 * message mid-turn (T-7e2c9a14b5f3, D-1202-teammate-queued-result-lines-cleared.md): instead of returning plain
 * "accepted" while the row waits in FIFO behind the running turn, the result says it is queued behind a running turn
 * and why (`origin_mismatch` or `busy`).
 */

import type { SessionEntry } from "../../config/sessions/types.js";
import { isGatewayDraining } from "../../process/command-queue.js";
import { CommandLane } from "../../process/lanes.js";
import { getTurnBudgetSnapshot } from "../../process/turn-budget.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { turnClassForGlobalLane } from "../pi-embedded-runner/lanes.js";
import { findActiveEmbeddedRunForChat, getEmbeddedSteerOutlook } from "../pi-embedded-runner/runs.js";
import { resolveSessionInputTurnLane } from "../session-input/turn-lane.js";
import { steerInputIsOutside, teammateOwnerTurnRefusal } from "../steering.js";
import type { QueuedDeliveryReason } from "./harness-delivery.js";

export type DiskHoldReason = "disk-critical" | "disk-safeguard";

export type TurnHeldFields = {
  turnHeld: true;
  holdReason: DiskHoldReason;
  holdNote: string;
};

/** Pure. The lead-cleared factual fields for a teammate send held by a disk pause (T-1202). */
export function diskHoldFields(reason: DiskHoldReason): TurnHeldFields {
  return reason === "disk-safeguard"
    ? {
        turnHeld: true,
        holdReason: "disk-safeguard",
        holdNote:
          "Background turns are paused: low-disk safeguard. Your message is queued and runs once space is freed.",
      }
    : {
        turnHeld: true,
        holdReason: "disk-critical",
        holdNote:
          "Background turns are paused: the disk is nearly full. Your message is queued and runs once space is freed.",
      };
}

type DiskHoldTargetEntry = Pick<
  SessionEntry,
  "reportsTo" | "spawnedBy" | "parentSessionKey" | "role" | "childSessionKeys" | "acp"
>;

/**
 * O(1) read-only check: returns the active disk hold when a teammate start/send
 * will dispatch a background turn that `turn-budget` currently pauses for disk,
 * and `undefined` when no disk hold is active, the target runs on `main` (e.g.
 * a lead or top chat), or an active run will take the message via steering.
 */
export function diskHoldOutlook(params: {
  sessionKey: string;
  entry?: DiskHoldTargetEntry;
  activeRunWillSteer?: boolean;
}): DiskHoldReason | undefined {
  if (params.activeRunWillSteer) {
    return undefined;
  }
  const snapshot = getTurnBudgetSnapshot();
  if (!snapshot.backgroundHeld) {
    return undefined;
  }
  const holdKey: DiskHoldReason | undefined = snapshot.holds.some((h) => h.key === "disk-safeguard")
    ? "disk-safeguard"
    : snapshot.holds.some((h) => h.key === "disk-critical")
      ? "disk-critical"
      : undefined;
  if (!holdKey) {
    return undefined;
  }
  const lane = resolveSessionInputTurnLane({
    sessionKey: params.sessionKey,
    entry: params.entry,
    engramAdmitted: false,
    operatorTyped: false,
  });
  return turnClassForGlobalLane(lane ?? CommandLane.Main) === "background" ? holdKey : undefined;
}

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
    refuseOwnerTurn: teammateOwnerTurnRefusal(params.inputProvenance),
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

/**
 * What a `teammate` send tells its sender about a coding harness that is working (`acp/harness-steer.ts`,
 * `harnessDeliveryOutlook`): "accepted" alone read as delivered while the message waited for the harness's turn to end
 * (24 Nov 2026). Facts for the sender's model, in its own field, never a delivery status of their own.
 *
 * And, from the harness's lead, a send that starts a turn on a harness carrying a large context gets the advice to
 * use a fresh coder for new work (`harnessReuseAdviceFor`, the memory-nudge plan's R3, `acp/harness-nudges.ts`).
 */

import { readHarnessContextFill } from "../../acp/harness-client/context-fill.js";
import { harnessReuseAdvice } from "../../acp/harness-nudges.js";
import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { harnessSessionStarter } from "../../mcp-server/harness-session/standing.js";

export type QueuedDeliveryReason = "origin_mismatch" | "busy";

/** `{ refused }`: the harness agent's account takes only a person's own chat, with the sentence that says so. */
export type HarnessDeliveryOutlook =
  | "joins-turn"
  | "next-turn"
  | "own-turn"
  | { queued: QueuedDeliveryReason }
  | { refused: string };

export function harnessDeliveryFields(outlook: HarnessDeliveryOutlook): {
  harnessDelivery: string;
  harnessDeliveryNote: string;
  queuedReason?: QueuedDeliveryReason;
} {
  if (typeof outlook === "object") {
    if ("refused" in outlook) {
      return { harnessDelivery: "refused", harnessDeliveryNote: outlook.refused };
    }
    return outlook.queued === "origin_mismatch"
      ? {
          harnessDelivery: "queued",
          queuedReason: "origin_mismatch",
          harnessDeliveryNote:
            "The harness is working on a turn with a different origin and cannot take your message into its running turn. It is queued, and the harness gets it as a turn of its own: after the running turn ends, or by cutting a turn that started before your message.",
        }
      : {
          harnessDelivery: "queued",
          queuedReason: "busy",
          harnessDeliveryNote:
            "The harness is working and cannot take your message into its running turn right now. It is queued, and the harness gets it as a turn of its own: after the running turn ends, or by cutting a turn that started before your message.",
        };
  }
  if (outlook === "next-turn") {
    return {
      harnessDelivery: "joins_next_turn",
      harnessDeliveryNote:
        "The harness is between two turns: your message is queued and joins its next turn when that starts, without cutting it. If that turn cannot take it, it gets a turn of its own after.",
    };
  }
  return outlook === "joins-turn"
    ? {
        harnessDelivery: "joins_running_turn",
        harnessDeliveryNote: "The harness is working: your message joins its running turn without cutting it.",
      }
    : {
        harnessDelivery: "queued",
        harnessDeliveryNote:
          "The harness is working and cannot take your message into its running turn. It is queued, and the harness gets it as a turn of its own: after the running turn ends, or by cutting a turn that started before your message.",
      };
}

/**
 * R3: the advice for a send from `fromSessionKey` to the harness session `sessionKey`, or undefined. A send starts a
 * turn when it takes a turn of its own (`own-turn` or `{ queued }`) or finds the harness idle (no outlook); one that
 * joins a running or coming turn is a follow-up, and a refused one runs nothing. Only the harness's lead is told: it
 * is the one who chooses between a fresh coder and this one.
 */
export function harnessReuseAdviceFor(params: {
  outlook: HarnessDeliveryOutlook | undefined;
  sessionKey: string;
  fromSessionKey: string;
  readEntry?: (sessionKey: string) => SessionEntry | undefined;
}): string | undefined {
  const startsOwnTurn =
    params.outlook === undefined ||
    params.outlook === "own-turn" ||
    (typeof params.outlook === "object" && "queued" in params.outlook);
  if (!startsOwnTurn) {
    return undefined;
  }
  const entry = (params.readEntry ?? ((key) => readAcpSessionEntry({ sessionKey: key })?.entry))(params.sessionKey);
  const lead = harnessSessionStarter(entry);
  return harnessReuseAdvice({
    fromLead: lead !== undefined && lead.toLowerCase() === params.fromSessionKey.trim().toLowerCase(),
    startsTurn: true,
    fill: readHarnessContextFill(entry),
    sessionKey: params.sessionKey,
  });
}

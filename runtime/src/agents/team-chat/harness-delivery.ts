/**
 * What a `teammate` send tells its sender about a coding harness that is working (`acp/harness-steer.ts`,
 * `harnessDeliveryOutlook`): "accepted" alone read as delivered while the message waited for the harness's turn to end
 * (24 Nov 2026). Facts for the sender's model, in its own field, never a delivery status of their own.
 *
 * And, from the harness's lead, a send that starts a turn on a harness carrying a large context gets the advice to
 * use a fresh coder for new work (`harnessReuseAdviceFor`, the memory-nudge plan's R3, `acp/harness-nudges.ts`).
 */

import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { getJournalDb } from "../../journal/database.js";
import { countSessionJournalTasks } from "../../journal/open-waits.js";
import { harnessSessionStarter } from "../../mcp-server/harness-session/standing.js";
import { COMPUTER_WAIT_MAX_TEXT } from "../session-input/computer-wait.js";
import { workerReuseAdvice } from "../worker-overload-check.js";

export type QueuedDeliveryReason = "origin_mismatch" | "busy";

/** `{ refused }`: the harness agent's account takes only a person's own chat, with the sentence that says so. */
export type HarnessDeliveryOutlook =
  | "joins-turn"
  | "next-turn"
  | "own-turn"
  | { queued: QueuedDeliveryReason }
  | { queued: "computer_away"; computerName: string }
  | { refused: string };

export function harnessDeliveryFields(outlook: HarnessDeliveryOutlook): {
  harnessDelivery: string;
  harnessDeliveryNote: string;
  queuedReason?: QueuedDeliveryReason | "computer_away";
} {
  if (typeof outlook === "object") {
    if ("refused" in outlook) {
      return { harnessDelivery: "refused", harnessDeliveryNote: outlook.refused };
    }
    if (outlook.queued === "computer_away") {
      return {
        harnessDelivery: "queued",
        queuedReason: "computer_away",
        harnessDeliveryNote:
          `${outlook.computerName}, the computer the harness runs on, is not connected. Your message is queued and ` +
          `waits up to ${COMPUTER_WAIT_MAX_TEXT} for it: the harness gets it when the computer connects, and you are ` +
          "told if it does not. Do not send it again.",
      };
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

function safeCountSessionTasks(sessionKey: string): number {
  try {
    return countSessionJournalTasks(getJournalDb(), sessionKey);
  } catch {
    return 0;
  }
}

/**
 * R3 (extended): reuse advice for a send from `fromSessionKey` to a worker session `sessionKey`, or undefined.
 * Covers both coding harnesses and embedded workers (tokens, context fill ratio, compactions, and distinct journal
 * tasks). A send starts a turn when it takes a turn of its own (`own-turn` or `{ queued }`) or finds the target idle
 * (no outlook); one that joins a running or coming turn is a follow-up, and a refused one runs nothing. Only the
 * worker's lead is told, and division leads (`role: "manager"`) are never flagged.
 */
export function harnessReuseAdviceFor(params: {
  outlook: HarnessDeliveryOutlook | undefined;
  sessionKey: string;
  fromSessionKey: string;
  readEntry?: (sessionKey: string) => SessionEntry | undefined;
  countTasks?: (sessionKey: string) => number;
}): string | undefined {
  const startsOwnTurn =
    params.outlook === undefined ||
    params.outlook === "own-turn" ||
    (typeof params.outlook === "object" && "queued" in params.outlook);
  if (!startsOwnTurn) {
    return undefined;
  }
  const entry = (
    params.readEntry ?? ((key) => readAcpSessionEntry({ sessionKey: key })?.entry ?? loadSessionEntry(key).entry)
  )(params.sessionKey);
  const lead = harnessSessionStarter(entry);
  const fromLead = lead !== undefined && lead.toLowerCase() === params.fromSessionKey.trim().toLowerCase();
  if (!fromLead) {
    return undefined;
  }
  const taskCount = (params.countTasks ?? safeCountSessionTasks)(params.sessionKey);
  return workerReuseAdvice({
    fromLead,
    startsTurn: true,
    sessionKey: params.sessionKey,
    entry,
    taskCount,
  });
}

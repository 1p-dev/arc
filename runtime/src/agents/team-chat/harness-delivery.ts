/**
 * What a `teammate` send tells its sender about a coding harness that is working (`acp/harness-steer.ts`,
 * `harnessDeliveryOutlook`): "accepted" alone read as delivered while the message waited for the harness's turn to end
 * (24 Nov 2026). Facts for the sender's model, in its own field, never a delivery status of their own.
 */

/** `{ refused }`: the harness agent's account takes only a person's own chat, with the sentence that says so. */
export type HarnessDeliveryOutlook = "joins-turn" | "next-turn" | "own-turn" | { refused: string };

export function harnessDeliveryFields(outlook: HarnessDeliveryOutlook): {
  harnessDelivery: string;
  harnessDeliveryNote: string;
} {
  if (typeof outlook === "object") {
    return { harnessDelivery: "refused", harnessDeliveryNote: outlook.refused };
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

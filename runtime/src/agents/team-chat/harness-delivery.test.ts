import { describe, expect, it } from "vitest";
import { harnessDeliveryFields } from "./harness-delivery.js";

/**
 * What a `teammate` send tells its sender about a working coding harness (24 Nov 2026: "accepted" alone read as
 * delivered while the message waited for the harness's turn to end).
 */
describe("harnessDeliveryFields", () => {
  it("a message the running turn takes says it joins that turn without cutting it", () => {
    const fields = harnessDeliveryFields("joins-turn");
    expect(fields.harnessDelivery).toBe("joins_running_turn");
    expect(fields.harnessDeliveryNote).toContain("joins its running turn");
    expect(fields.harnessDeliveryNote).toContain("without cutting it");
  });

  it("a message the running turn cannot take says it is queued for a turn of its own", () => {
    const fields = harnessDeliveryFields("own-turn");
    expect(fields.harnessDelivery).toBe("queued");
    expect(fields.harnessDeliveryNote).toContain("cannot take your message into its running turn");
    expect(fields.harnessDeliveryNote).toContain("turn of its own");
  });

  it("names origin_mismatch and busy reasons on queued harness sends with cleared wording", () => {
    expect(harnessDeliveryFields({ queued: "origin_mismatch" })).toEqual({
      harnessDelivery: "queued",
      queuedReason: "origin_mismatch",
      harnessDeliveryNote:
        "The harness is working on a turn with a different origin and cannot take your message into its running turn. It is queued, and the harness gets it as a turn of its own: after the running turn ends, or by cutting a turn that started before your message.",
    });
    expect(harnessDeliveryFields({ queued: "busy" })).toEqual({
      harnessDelivery: "queued",
      queuedReason: "busy",
      harnessDeliveryNote:
        "The harness is working and cannot take your message into its running turn right now. It is queued, and the harness gets it as a turn of its own: after the running turn ends, or by cutting a turn that started before your message.",
    });
  });

  it("names the computer a message waits for, how long, and that it need not be sent again", () => {
    const fields = harnessDeliveryFields({ queued: "computer_away", computerName: "work-pc" });
    expect(fields).toMatchObject({ harnessDelivery: "queued", queuedReason: "computer_away" });
    expect(fields.harnessDeliveryNote).toContain("work-pc, the computer the harness runs on, is not connected");
    expect(fields.harnessDeliveryNote).toContain("24 hours");
    expect(fields.harnessDeliveryNote).toContain("Do not send it again");
  });

  it("a message for a harness between turns says it is queued and joins the next turn", () => {
    const fields = harnessDeliveryFields("next-turn");
    expect(fields.harnessDelivery).toBe("joins_next_turn");
    expect(fields.harnessDeliveryNote).toContain("queued and joins its next turn");
    expect(fields.harnessDeliveryNote).toContain("turn of its own");
  });

  it("names its facts in their own fields, never as a status", () => {
    expect(Object.keys(harnessDeliveryFields("joins-turn")).toSorted()).toEqual([
      "harnessDelivery",
      "harnessDeliveryNote",
    ]);
    expect(Object.keys(harnessDeliveryFields("own-turn")).toSorted()).toEqual([
      "harnessDelivery",
      "harnessDeliveryNote",
    ]);
  });
});

describe("a send the agent-use switch refuses (A-1127-11)", () => {
  it("tells the sender the refusal, in the switch's sentence", () => {
    expect(harnessDeliveryFields({ refused: "gem runs on an account whose switch is off." })).toEqual({
      harnessDelivery: "refused",
      harnessDeliveryNote: "gem runs on an account whose switch is off.",
    });
  });
});

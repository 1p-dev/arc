import { describe, expect, it } from "vitest";
import {
  parseUsedFor,
  parseUsedForRows,
  placesFromSwitches,
  placesPickedOnly,
  stepSwitchStartsOn,
  usesThatBill,
  type UsedForRow,
} from "@/gateway/accountUsedFor";

// The Used for answer is the runtime's: the page reads it off the wire, names
// what it can name, and says what the person's switches write.
describe("reading the Used for answer", () => {
  // Frank, 2026-11-16 (the production sweep's answer 2): the row carries the operator's recorded yes and needs_ok.
  it("keeps the operator's recorded yes and the needs-ok reason, and drops a yes it cannot read", () => {
    const rows = parseUsedForRows([
      { kind: "chat", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, why: "needs_ok" },
      { kind: "embedding", place: "routable", routable: true, phrase: "pay_per_use", canBill: true, allowed: { by: "operator", at: 5, via: "page", phrase: "pay_per_use" } },
      { kind: "transcription", place: "routable", routable: true, phrase: "pay_per_use", canBill: true, allowed: { by: "agent", at: 5 } },
    ]);
    expect(rows[0]).toMatchObject({ why: "needs_ok" });
    expect(rows[1]?.allowed).toEqual({ by: "operator", at: 5, via: "page" });
    expect(rows[2]).not.toHaveProperty("allowed");
  });

  it("keeps the runtime's rows in its order, with the UI's words for each phrase", () => {
    const answer = parseUsedFor({
      ok: true,
      profileId: "openai:default",
      stepOpen: true,
      rows: [
        { kind: "spoken-replies", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, proposed: "routable", held: true },
        { kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false },
      ],
    });
    expect(answer).toEqual({
      profileId: "openai:default",
      stepOpen: true,
      rows: [
        { kind: "spoken-replies", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, proposed: "routable", held: true },
        { kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false },
      ],
    });
  });

  it("keeps the runtime's why, the plan accounts that cover the kind and where the account comes in the order", () => {
    const answer = parseUsedFor({
      profileId: "openai:default",
      rows: [
        { kind: "chat", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, decidedBy: "account", why: "plan_covers", coveredBy: ["anthropic:max", 3] },
        { kind: "spoken-replies", place: "routable", routable: true, phrase: "pay_per_use", canBill: true, decidedBy: "nothing", position: 1 },
        { kind: "embedding", place: "routable", routable: true, phrase: "pay_per_use", canBill: true, why: "because", position: 0 },
      ],
    });
    expect(answer?.rows[0]).toMatchObject({ decidedBy: "account", why: "plan_covers", coveredBy: ["anthropic:max"] });
    expect(answer?.rows[1]).toMatchObject({ decidedBy: "nothing", position: 1 });
    // A why or a position this build cannot read is left out, never shown.
    expect(answer?.rows[2]).not.toHaveProperty("why");
    expect(answer?.rows[2]).not.toHaveProperty("position");
  });

  it("reads a row that does not say whether it can bill as one that can", () => {
    const answer = parseUsedFor({ profileId: "x:default", rows: [{ kind: "embedding", place: "routable", routable: true, phrase: "included" }] });
    expect(answer?.stepOpen).toBe(false);
    expect(answer?.rows).toEqual([{ kind: "embedding", place: "routable", routable: true, phrase: "included", canBill: true }]);
  });

  it("is no answer at all when a row names a kind or a phrase this build cannot: a dropped row could be one that bills", () => {
    const rows = [
      { kind: "speech", place: "routable", routable: true, phrase: "free", canBill: false },
      { kind: "chat", place: "routable", routable: true, phrase: "gratis", canBill: false },
      { kind: "embedding", place: "routable", routable: true, phrase: "included", canBill: false },
    ];
    expect(parseUsedForRows(rows)).toEqual([{ kind: "embedding", place: "routable", routable: true, phrase: "included", canBill: false }]);
    expect(parseUsedFor({ profileId: "x:default", rows })).toBeUndefined();
  });

  it("is nothing when the payload is not an answer", () => {
    expect(parseUsedFor(undefined)).toBeUndefined();
    expect(parseUsedFor({ rows: [] })).toBeUndefined();
    expect(parseUsedFor({ profileId: "a:b" })).toBeUndefined();
  });
});

describe("what the switches write", () => {
  const rows: UsedForRow[] = [
    { kind: "chat", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, proposed: "not_routable" },
    { kind: "embedding", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, proposed: "routable", held: true },
    { kind: "pdf-reading", place: "routable", routable: true, phrase: "in_your_plan", canBill: false },
  ];

  it("start where the default proposes while the step is open, else where the account is", () => {
    expect(rows.map(stepSwitchStartsOn)).toEqual([false, true, true]);
  });

  it("Done writes every row where its switch stands", () => {
    expect(placesFromSwitches(rows, { chat: false, embedding: true, "pdf-reading": true })).toEqual([
      { kind: "chat", place: "not_routable" },
      { kind: "embedding", place: "routable" },
      { kind: "pdf-reading", place: "routable" },
    ]);
  });

  it("only when picked writes every use that can bill off and leaves the rest where they stand", () => {
    expect(placesPickedOnly(rows, { chat: true, embedding: true, "pdf-reading": true })).toEqual([
      { kind: "chat", place: "not_routable" },
      { kind: "embedding", place: "not_routable" },
      { kind: "pdf-reading", place: "routable" },
    ]);
  });

  it("counts as billing only a use that is on and can bill", () => {
    expect(usesThatBill([...rows, { ...rows[0], routable: true, place: "routable" }]).map((row) => row.kind)).toEqual(["chat"]);
  });
});

import { describe, expect, it } from "vitest";
import { userSpeakerLabel } from "../../sessions/message-speaker.js";
import { STARTING_MESSAGES } from "./operator-run.fixture.js";
import { isOperatorRun } from "./operator-run.js";

// #224b: the operator's own message goes first. It counts only when the
// speaker test and the inside rule both say it is the operator's.
describe("isOperatorRun (#224b)", () => {
  const { operator, contact, teammate, systemEntry, app } = STARTING_MESSAGES;

  it("counts the operator's own typed message", () => {
    expect(operator.turn.origin).toBe("operator");
    expect(isOperatorRun(operator.run, operator.turn)).toBe(true);
  });

  it("never counts a contact's plain message, which the speaker test alone reads as User", () => {
    expect(userSpeakerLabel({ role: "user", provenance: contact.run.inputProvenance })).toBe("User");
    expect(contact.turn.origin).toBe("contact");
    expect(isOperatorRun(contact.run, contact.turn)).toBe(false);
  });

  it("never counts a teammate's message, though it carries the operator's origin", () => {
    expect(teammate.turn.origin).toBe("operator");
    expect(isOperatorRun(teammate.run, teammate.turn)).toBe(false);
  });

  it("never counts the runtime's own entry that continues the operator's turn", () => {
    expect(systemEntry.turn.origin).toBe("operator");
    expect(isOperatorRun(systemEntry.run, systemEntry.turn)).toBe(false);
    // Nor one that rides a plain row: the entry itself is what refuses it.
    expect(isOperatorRun({ trigger: "user", inputSystemEntries: [{}] }, operator.turn)).toBe(false);
  });

  it("never counts an app on the API", () => {
    expect(isOperatorRun(app.run, app.turn)).toBe(false);
  });

  it("counts only a turn a message starts: not a heartbeat, a scheduled run or a compaction", () => {
    expect(isOperatorRun({ ...operator.run, trigger: "heartbeat" }, operator.turn)).toBe(false);
    expect(isOperatorRun({ ...operator.run, trigger: "cron" }, operator.turn)).toBe(false);
    expect(isOperatorRun({ ...operator.run, trigger: undefined }, operator.turn)).toBe(false);
    expect(isOperatorRun({ ...operator.run, compactOnly: { operationId: "c1" } }, operator.turn)).toBe(false);
  });

  it("never counts a turn with no origin", () => {
    expect(isOperatorRun(operator.run, { passedOn: false })).toBe(false);
  });
});

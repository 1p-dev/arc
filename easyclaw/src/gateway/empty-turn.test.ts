import { describe, expect, it } from "vitest";
import { emptyTurnField, EMPTY_TURN_REASONS, resolveEmptyTurnReason } from "./empty-turn.js";

/**
 * #545. The rule under test is "never fabricate prose": a turn that produced
 * nothing says so, and says which kind of nothing, rather than being given
 * words it never spoke.
 */
describe("resolveEmptyTurnReason", () => {
  it("says nothing at all about a turn that produced text", () => {
    // The guarantee that makes the field additive rather than a contract
    // change for everyone: an ordinary answer carries no reason.
    for (const producedText of ["hello", " a ", "0"]) {
      expect(resolveEmptyTurnReason({ result: { meta: { aborted: true } }, producedText })).toBeUndefined();
    }
  });

  it("treats whitespace-only output as empty", () => {
    // "   " is not an answer, and calling it one would hide the same defect
    // behind a space.
    expect(resolveEmptyTurnReason({ result: {}, producedText: "   \n" })).toBe("no_output");
  });

  it("reports an aborted run as interrupted", () => {
    expect(resolveEmptyTurnReason({ result: { meta: { aborted: true } }, producedText: "" })).toBe(
      "interrupted",
    );
  });

  it("prefers interrupted over tool_only: the abort is the thing that happened", () => {
    expect(
      resolveEmptyTurnReason({
        result: { meta: { aborted: true, stopReason: "tool_calls" } },
        producedText: "",
      }),
    ).toBe("interrupted");
  });

  it("reports a tool-only turn from either signal the run gives", () => {
    expect(
      resolveEmptyTurnReason({ result: { meta: { stopReason: "tool_calls" } }, producedText: "" }),
    ).toBe("tool_only");
    expect(
      resolveEmptyTurnReason({
        result: { meta: { pendingToolCalls: [{ id: "t1", name: "read" }] } },
        producedText: "",
      }),
    ).toBe("tool_only");
  });

  it("falls back to no_output rather than guessing", () => {
    for (const result of [
      undefined,
      null,
      {},
      { meta: undefined },
      { meta: "not-an-object" },
      { meta: { aborted: false } },
      { meta: { stopReason: "completed" } },
      { meta: { pendingToolCalls: [] } },
    ]) {
      expect(resolveEmptyTurnReason({ result, producedText: "" })).toBe("no_output");
    }
  });

  it("only ever answers with the documented vocabulary", () => {
    const reason = resolveEmptyTurnReason({ result: { meta: { aborted: true } }, producedText: "" });
    expect(EMPTY_TURN_REASONS).toContain(reason);
  });
});

describe("emptyTurnField", () => {
  it("is absent for a turn with content, and present otherwise", () => {
    expect(emptyTurnField(undefined)).toEqual({});
    expect("easy_empty_reason" in emptyTurnField(undefined)).toBe(false);
    expect(emptyTurnField("no_output")).toEqual({ easy_empty_reason: "no_output" });
  });
});

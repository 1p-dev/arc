/**
 * A question's choices on every channel (`runtime/src/channels/operator/choices.ts`):
 * buttons where the channel renders them, a numbered list elsewhere, and a
 * reply of a number or of a choice's text picking that choice. The asker's
 * recommendation comes first, marked, and every choice still answers with its
 * own text (Frank, 26 Nov 2026). "Explain more" comes last, a button of its
 * own that is never a choice (Frank, 26 Nov 2026).
 */

import { describe, expect, it } from "vitest";
import {
  normaliseOperatorOptions,
  normaliseOperatorRecommendation,
  numberedOperatorOptions,
  operatorChoiceAnswers,
  operatorOptionButtons,
  parseOperatorChoiceValue,
  parseOperatorExplainValue,
  recommendationTooLong,
  resolveOperatorChoiceAnswer,
} from "../../runtime/src/channels/operator/choices.js";

describe("operator choices", () => {
  it("keeps two to ten distinct, trimmed, short choices", () => {
    expect(normaliseOperatorOptions([" Yes ", "No", "yes", "", 7 as unknown as string])).toEqual(["Yes", "No"]);
    expect(normaliseOperatorOptions(["only one"])).toBeUndefined();
    expect(normaliseOperatorOptions(undefined)).toBeUndefined();
    expect(normaliseOperatorOptions(Array.from({ length: 12 }, (_, i) => `choice ${i}`))).toHaveLength(10);
    expect(normaliseOperatorOptions(["x".repeat(80), "y"])?.[0]).toHaveLength(60);
  });

  it("numbers the choices for a channel without buttons", () => {
    expect(numberedOperatorOptions(["Ship it", "Hold"])).toBe("1. Ship it\n2. Hold");
  });

  it("gives each button a value naming the request and the choice, inside Telegram's 64 bytes", () => {
    const interactive = operatorOptionButtons("op_muie1yxr_e2faf401", ["Ship it", "Hold"]);
    expect(interactive).toEqual({
      blocks: [
        {
          type: "buttons",
          buttons: [
            { label: "Ship it", value: "opr:op_muie1yxr_e2faf401:0" },
            { label: "Hold", value: "opr:op_muie1yxr_e2faf401:1" },
          ],
        },
      ],
    });
    for (const button of (interactive.blocks[0] as { buttons: Array<{ value: string }> }).buttons) {
      expect(Buffer.byteLength(button.value)).toBeLessThanOrEqual(64);
    }
  });

  it("reads a pressed button's value back, and nothing else", () => {
    expect(parseOperatorChoiceValue("opr:op_abc_123:1")).toEqual({ requestId: "op_abc_123", index: 1 });
    expect(parseOperatorChoiceValue(" opr:op_abc_123:0 ")).toEqual({ requestId: "op_abc_123", index: 0 });
    expect(parseOperatorChoiceValue("opr:op_abc_123")).toBeNull();
    expect(parseOperatorChoiceValue("please opr:op_abc_123:1")).toBeNull();
    expect(parseOperatorChoiceValue(undefined)).toBeNull();
  });

  it("takes a number or a choice's text as that choice, and anything else as written", () => {
    const options = ["Ship it", "Hold"];
    expect(resolveOperatorChoiceAnswer(options, "2")).toBe("Hold");
    expect(resolveOperatorChoiceAnswer(options, "1.")).toBe("Ship it");
    expect(resolveOperatorChoiceAnswer(options, "ship IT")).toBe("Ship it");
    expect(resolveOperatorChoiceAnswer(options, "3")).toBe("3");
    expect(resolveOperatorChoiceAnswer(options, "hold until Monday")).toBe("hold until Monday");
    expect(resolveOperatorChoiceAnswer(undefined, " 2 ")).toBe("2");
  });
});

describe("operator choices: the asker's recommendation", () => {
  const options = ["Ship it", "Hold", "Ask the team"];

  /** The buttons a channel draws, as label and the answer a press on each gives. */
  function pressed(requestId: string, opts: string[] | undefined, recommendation?: string) {
    const interactive = operatorOptionButtons(requestId, opts, recommendation);
    const answers = operatorChoiceAnswers(opts, recommendation);
    return (interactive.blocks[0] as { buttons: Array<{ label: string; value: string }> }).buttons.map((button) => ({
      label: button.label,
      answers: answers[parseOperatorChoiceValue(button.value)?.index ?? -1],
    }));
  }

  it("is filed as the option's own text when it names one, in any case, and as written otherwise", () => {
    expect(normaliseOperatorRecommendation(" hold ", options)).toBe("Hold");
    expect(normaliseOperatorRecommendation("  Wait until Monday ", options)).toBe("Wait until Monday");
    expect(normaliseOperatorRecommendation("Wait", undefined)).toBe("Wait");
    expect(normaliseOperatorRecommendation("   ", options)).toBeUndefined();
    expect(normaliseOperatorRecommendation(undefined, options)).toBeUndefined();
  });

  it("is refused past 80 characters, counted without the spaces around it", () => {
    expect(recommendationTooLong("x".repeat(80))).toBe(false);
    expect(recommendationTooLong(`  ${"x".repeat(80)}  `)).toBe(false);
    expect(recommendationTooLong("x".repeat(81))).toBe(true);
    expect(recommendationTooLong(undefined)).toBe(false);
  });

  it("puts a recommended option first, marked, and the others after it in their order", () => {
    expect(numberedOperatorOptions(options, "Hold")).toBe("1. ✓ Hold\n2. Ship it\n3. Ask the team");
    expect(pressed("op_abc_123", options, "Hold")).toEqual([
      { label: "✓ Hold", answers: "Hold" },
      { label: "Ship it", answers: "Ship it" },
      { label: "Ask the team", answers: "Ask the team" },
    ]);
  });

  it("makes a recommendation that is not an option its own first choice", () => {
    expect(numberedOperatorOptions(options, "Wait until Monday")).toBe(
      "1. ✓ Wait until Monday\n2. Ship it\n3. Hold\n4. Ask the team",
    );
    expect(pressed("op_abc_123", options, "Wait until Monday")).toEqual([
      { label: "✓ Wait until Monday", answers: "Wait until Monday" },
      { label: "Ship it", answers: "Ship it" },
      { label: "Hold", answers: "Hold" },
      { label: "Ask the team", answers: "Ask the team" },
    ]);
    // A question with no options still offers it, as its one choice.
    expect(pressed("op_abc_123", undefined, "Use SQLite")).toEqual([{ label: "✓ Use SQLite", answers: "Use SQLite" }]);
  });

  it("leaves the choices as they were with no recommendation", () => {
    expect(numberedOperatorOptions(options)).toBe("1. Ship it\n2. Hold\n3. Ask the team");
    expect(pressed("op_abc_123", options).map((button) => button.label)).toEqual(options);
    expect(operatorOptionButtons("op_abc_123", undefined)).toEqual({ blocks: [{ type: "buttons", buttons: [] }] });
  });

  it("moves no button's value: each names its choice's place among the answers, not on screen", () => {
    const interactive = operatorOptionButtons("op_abc_123", options, "Ask the team");
    expect(interactive.blocks[0]).toEqual({
      type: "buttons",
      buttons: [
        { label: "✓ Ask the team", value: "opr:op_abc_123:2" },
        { label: "Ship it", value: "opr:op_abc_123:0" },
        { label: "Hold", value: "opr:op_abc_123:1" },
      ],
    });
  });

  it("keeps a marked label within the 80 characters Discord takes", () => {
    const long = "y".repeat(80);
    const [first] = pressed("op_abc_123", options, long);
    expect(first.label).toHaveLength(80);
    expect(first.label.startsWith("✓ y")).toBe(true);
    expect(first.label.endsWith("…")).toBe(true);
    expect(first.answers).toBe(long);
  });

  it("takes a number as the choice shown at that place, and a choice's text as that choice", () => {
    expect(resolveOperatorChoiceAnswer(options, "1", "Hold")).toBe("Hold");
    expect(resolveOperatorChoiceAnswer(options, "2", "Hold")).toBe("Ship it");
    expect(resolveOperatorChoiceAnswer(options, "3", "Hold")).toBe("Ask the team");
    expect(resolveOperatorChoiceAnswer(options, "1", "Wait until Monday")).toBe("Wait until Monday");
    expect(resolveOperatorChoiceAnswer(options, "4", "Wait until Monday")).toBe("Ask the team");
    expect(resolveOperatorChoiceAnswer(options, "wait UNTIL monday", "Wait until Monday")).toBe("Wait until Monday");
    expect(resolveOperatorChoiceAnswer(undefined, "1", "Use SQLite")).toBe("Use SQLite");
    expect(resolveOperatorChoiceAnswer(options, "something else", "Hold")).toBe("something else");
  });
});

describe("operator choices: Explain more", () => {
  const options = ["Ship it", "Hold"];

  it("comes last, after the choices and the recommended one first, when the question can be explained", () => {
    expect(operatorOptionButtons("op_muie1yxr_e2faf401", options, "Hold", { explain: true }).blocks[0]).toEqual({
      type: "buttons",
      buttons: [
        { label: "✓ Hold", value: "opr:op_muie1yxr_e2faf401:1" },
        { label: "Ship it", value: "opr:op_muie1yxr_e2faf401:0" },
        { label: "Explain more", value: "opx:op_muie1yxr_e2faf401" },
      ],
    });
    // With no choices it is the one button; without `explain` nothing is added.
    expect(operatorOptionButtons("op_abc_123", undefined, undefined, { explain: true }).blocks[0]).toEqual({
      type: "buttons",
      buttons: [{ label: "Explain more", value: "opx:op_abc_123" }],
    });
    expect(operatorOptionButtons("op_abc_123", options).blocks[0]).toEqual({
      type: "buttons",
      buttons: [
        { label: "Ship it", value: "opr:op_abc_123:0" },
        { label: "Hold", value: "opr:op_abc_123:1" },
      ],
    });
  });

  it("has a value of its own, read back only as an explain, never as a choice, inside Telegram's 64 bytes", () => {
    expect(parseOperatorExplainValue("opx:op_abc_123")).toEqual({ requestId: "op_abc_123" });
    expect(parseOperatorExplainValue(" opx:op_abc_123 ")).toEqual({ requestId: "op_abc_123" });
    expect(parseOperatorChoiceValue("opx:op_abc_123")).toBeNull();
    expect(parseOperatorExplainValue("opr:op_abc_123:0")).toBeNull();
    expect(parseOperatorExplainValue("opx:op_abc_123:0")).toBeNull();
    expect(parseOperatorExplainValue("please opx:op_abc_123")).toBeNull();
    expect(parseOperatorExplainValue(undefined)).toBeNull();
    // The longest id it reads still fits a Telegram button's data; a longer one is not read.
    const longest = `opx:${"a".repeat(60)}`;
    expect(Buffer.byteLength(longest)).toBe(64);
    expect(parseOperatorExplainValue(longest)).toEqual({ requestId: "a".repeat(60) });
    expect(parseOperatorExplainValue(`opx:${"a".repeat(61)}`)).toBeNull();
  });
});

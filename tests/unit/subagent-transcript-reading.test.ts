import { describe, it, expect } from "vitest";
import {
  extractContentText,
  extractLastAssistantText,
} from "../../easyclaw/src/flowdown/runtime/subagent-messages.js";
import {
  parseHealingDecision,
  summariseHealingText,
} from "../../easyclaw/src/flowdown/runtime/healing.js";

/**
 * Pins for the pure text readers behind every subagent result: agent calls
 * (flowRuntimeGateway) and healing outcomes both turn a session transcript
 * into a decision through these, and none of the four was named by any test.
 */

describe("extractContentText", () => {
  it("passes a plain string through", () => {
    expect(extractContentText("hello")).toBe("hello");
  });

  it("joins the text parts of a content array with newlines", () => {
    expect(extractContentText([{ type: "text", text: "one" }, { type: "text", text: "two" }])).toBe(
      "one\ntwo",
    );
  });

  it("keeps bare strings inside the array", () => {
    expect(extractContentText(["one", { text: "two" }])).toBe("one\ntwo");
  });

  /** A tool-use part carries no `text`, and must not become "undefined". */
  it("skips parts with no text rather than stringifying them", () => {
    expect(extractContentText([{ type: "tool_use", id: "t1" }, { text: "after" }])).toBe("after");
  });

  it("answers empty for anything that is neither string nor array", () => {
    expect(extractContentText(null)).toBe("");
    expect(extractContentText({ text: "not an array" })).toBe("");
  });
});

describe("extractLastAssistantText", () => {
  /** The LAST assistant message with any text, not the first and not the user's. */
  it("reads the most recent assistant message that has text", () => {
    expect(
      extractLastAssistantText([
        { role: "assistant", content: "first" },
        { role: "user", content: "ignored" },
        { role: "assistant", content: "second" },
      ]),
    ).toBe("second");
  });

  it("skips a later assistant message that is empty or whitespace", () => {
    expect(
      extractLastAssistantText([
        { role: "assistant", content: "real answer" },
        { role: "assistant", content: "   " },
      ]),
    ).toBe("real answer");
  });

  it("trims what it returns", () => {
    expect(extractLastAssistantText([{ role: "assistant", content: "  padded  " }])).toBe("padded");
  });

  it("answers empty when no assistant message has text", () => {
    expect(extractLastAssistantText([{ role: "user", content: "hi" }])).toBe("");
    expect(extractLastAssistantText([])).toBe("");
  });
});

describe("parseHealingDecision", () => {
  /**
   * The decision is read out of prose, so the pin is on the vocabulary and on
   * the refusal to invent one: an unrecognised word is null, never a guess.
   */
  it("reads a decision stated in the prompt's own vocabulary", () => {
    expect(parseHealingDecision("- decision: no_change")).toBe("no_change");
    expect(parseHealingDecision("Decision -- fix_artifact")).toBe("fix_artifact");
    expect(parseHealingDecision("DECISION: UNSAFE_TO_FIX")).toBe("unsafe_to_fix");
  });

  it("answers null for a word outside the vocabulary", () => {
    expect(parseHealingDecision("decision: rewrite_everything")).toBeNull();
  });

  it("answers null when no decision is stated", () => {
    expect(parseHealingDecision("I had a look and it seems fine.")).toBeNull();
  });

  /** The separator window is bounded, so a decision far from the word is not claimed. */
  it("does not reach across a long gap to claim a decision", () => {
    expect(parseHealingDecision(`decision${" ".repeat(30)}no_change`)).toBeNull();
  });
});

describe("summariseHealingText", () => {
  it("collapses whitespace", () => {
    expect(summariseHealingText("one\n\n  two   three")).toBe("one two three");
  });

  it("answers null for an empty or whitespace-only reply", () => {
    expect(summariseHealingText("   \n  ")).toBeNull();
    expect(summariseHealingText("")).toBeNull();
  });

  it("truncates a long conclusion with an ellipsis rather than cutting silently", () => {
    const summary = summariseHealingText("x".repeat(900));
    expect(summary).toHaveLength(600);
    expect(summary?.endsWith("…")).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { quoteTelegramReasoning, splitTelegramReasoningText } from "./reasoning-lane-coordinator.js";
import { markdownToTelegramHtml } from "./format.js";

describe("splitTelegramReasoningText", () => {
  it("splits real tagged reasoning and answer", () => {
    expect(splitTelegramReasoningText("<think>example</think>Done")).toEqual({
      reasoningText: "Reasoning:\n_example_",
      answerText: "Done",
    });
  });

  it("ignores literal think tags inside inline code", () => {
    const text = "Use `<think>example</think>` literally.";
    expect(splitTelegramReasoningText(text)).toEqual({
      answerText: text,
    });
  });

  it("ignores literal think tags inside fenced code", () => {
    const text = "```xml\n<think>example</think>\n```";
    expect(splitTelegramReasoningText(text)).toEqual({
      answerText: text,
    });
  });

  it("does not emit partial reasoning tag prefixes", () => {
    expect(splitTelegramReasoningText("  <thi")).toEqual({});
  });
});

describe("quoteTelegramReasoning", () => {
  it("quotes the body and keeps the Reasoning: header outside the quote", () => {
    expect(quoteTelegramReasoning("Reasoning:\n_step one_")).toBe("Reasoning:\n> _step one_");
  });

  it("quotes every body line of multi-line reasoning", () => {
    expect(quoteTelegramReasoning("Reasoning:\n_first_\n_second_")).toBe(
      "Reasoning:\n> _first_\n> _second_",
    );
  });

  it("keeps blank body lines inside the quote as bare '>'", () => {
    expect(quoteTelegramReasoning("Reasoning:\n_first_\n\n_second_")).toBe(
      "Reasoning:\n> _first_\n>\n> _second_",
    );
  });

  it("is idempotent on already-quoted reasoning", () => {
    const once = quoteTelegramReasoning("Reasoning:\n_step_");
    expect(quoteTelegramReasoning(once)).toBe(once);
  });

  it("renders long quoted reasoning as a collapsible Telegram blockquote", () => {
    const reasoning = `Reasoning:\n${Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join("\n")}`;
    const html = markdownToTelegramHtml(quoteTelegramReasoning(reasoning));
    expect(html.startsWith("Reasoning:")).toBe(true);
    expect(html).toContain("<blockquote expandable>");
  });
});

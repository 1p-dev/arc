import { describe, expect, it } from "vitest";
import { isOverlayDurable, isOverlayEmpty } from "@/lib/overlay-durable";

const rows = [
  { role: "user" as const, content: "check the repos" },
  {
    role: "assistant" as const,
    content: [
      { type: "thinking", thinking: "Looking at the repos." },
      { type: "text", text: "Checking now." },
      { type: "toolCall", id: "call-1", name: "read" },
    ],
  },
  { role: "toolResult" as const, toolCallId: "call-1", content: [{ type: "text", text: "ok" }] },
  { role: "assistant" as const, content: "All there." },
];
const overlay = (text = "", reasoning = "", tools: Array<{ toolCallId: string; done: boolean }> = []) => ({
  text,
  reasoning,
  tools,
});

describe("isOverlayDurable", () => {
  it("holds when the text, the reasoning, each call and each finished result have their rows", () => {
    expect(isOverlayDurable(overlay("All there.", "Looking at the repos.", [{ toolCallId: "call-1", done: true }]), rows))
      .toBe(true);
    expect(isOverlayDurable(overlay("Checking"), rows)).toBe(true);
  });

  it("fails on live text, reasoning or a tool the transcript does not have yet", () => {
    expect(isOverlayDurable(overlay("All there. And more"), rows)).toBe(false);
    expect(isOverlayDurable(overlay("", "Thinking further"), rows)).toBe(false);
    expect(isOverlayDurable(overlay("", "", [{ toolCallId: "call-2", done: false }]), rows)).toBe(false);
    expect(isOverlayDurable(overlay("", "", [{ toolCallId: "call-1", done: true }]), rows.slice(0, 2))).toBe(false);
  });

  it("reads text from assistant rows only, never the person's or a tool's", () => {
    expect(isOverlayDurable(overlay("check the repos"), rows)).toBe(false);
    expect(isOverlayDurable(overlay("ok"), rows)).toBe(false);
  });
});

describe("isOverlayEmpty", () => {
  it("is empty only with no text, no reasoning and no tools", () => {
    expect(isOverlayEmpty(overlay())).toBe(true);
    expect(isOverlayEmpty(overlay("a"))).toBe(false);
    expect(isOverlayEmpty(overlay("", "", [{ toolCallId: "x", done: false }]))).toBe(false);
  });
});

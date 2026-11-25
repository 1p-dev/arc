import { describe, expect, it } from "vitest";
import { CLAUDE_HARNESS, CODEX_HARNESS } from "../../canon/harnesses/index.js";
import { steerTextWithCutNote } from "./steer-cut-note.js";

// A-1125-27: Ops' worker (Claude Code) read its own steered message's interrupt as an operator stop and halted.
describe("the note Arc adds to a steer that stops a running tool call", () => {
  it("tells Claude Code, before the message, that a call stopped with its refusal words was the message arriving", () => {
    const text = steerTextWithCutNote({
      definition: CLAUDE_HARNESS,
      text: "From your lead: go on.",
      toolCallsInFlight: 1,
    });
    expect(text.startsWith("[Arc] A tool call that was still running")).toBe(true);
    expect(text).toContain("The user doesn't want to take this action right now.");
    expect(text).toContain("not a refusal: nobody declined it, and nobody asked you to stop");
    expect(text.endsWith("\n\nFrom your lead: go on.")).toBe(true);
  });

  it("adds nothing when no call was running", () => {
    expect(steerTextWithCutNote({ definition: CLAUDE_HARNESS, text: "hi", toolCallsInFlight: 0 })).toBe("hi");
  });

  it("adds nothing for a harness whose steer stops no call (Codex steers with turn/steer)", () => {
    expect(steerTextWithCutNote({ definition: CODEX_HARNESS, text: "hi", toolCallsInFlight: 3 })).toBe("hi");
  });
});

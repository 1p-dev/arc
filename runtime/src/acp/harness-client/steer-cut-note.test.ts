import { describe, expect, it } from "vitest";
import { CLAUDE_HARNESS, CODEX_HARNESS } from "../../canon/harnesses/index.js";
import { steerTextWithCutNote } from "./steer-cut-note.js";

// A-1125-27: Ops' worker (Claude Code) read its own steered message's interrupt as an operator stop and halted.
describe("the note Arc adds to a steer that stops a running tool call", () => {
  it("names the stopped call, says it was not the operator, and comes before the message", () => {
    const text = steerTextWithCutNote({
      definition: CLAUDE_HARNESS,
      text: "From your lead: go on.",
      toolCallsInFlight: ["mcp__player-one__context_search"],
    });
    expect(
      text.startsWith('[Arc, not the operator] Your tool call "mcp__player-one__context_search" was still running'),
    ).toBe(true);
    expect(text).toContain("The user doesn't want to take this action right now.");
    expect(text).toContain("It was NOT the operator, nobody refused it, and nobody asked you to stop or wait.");
    expect(text.endsWith("\n\nFrom your lead: go on.")).toBe(true);
  });

  it("names every call that was still running", () => {
    const text = steerTextWithCutNote({
      definition: CLAUDE_HARNESS,
      text: "hi",
      toolCallsInFlight: ["Bash", "Read file"],
    });
    expect(text).toContain('Your tool calls "Bash" and "Read file" were still running');
  });

  it("adds nothing when no call was running", () => {
    expect(steerTextWithCutNote({ definition: CLAUDE_HARNESS, text: "hi", toolCallsInFlight: [] })).toBe("hi");
  });

  it("adds nothing for a harness whose steer stops no call (Codex steers with turn/steer)", () => {
    expect(steerTextWithCutNote({ definition: CODEX_HARNESS, text: "hi", toolCallsInFlight: ["Bash"] })).toBe("hi");
  });
});

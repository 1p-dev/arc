import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isSilentReplyStreamingPrefix,
  parseAssistantTaggedText,
  sanitizeAssistantText,
} from "@/lib/sanitize-text";

describe("sanitize-text", () => {
  it("extracts <think> blocks, JSON thinking blocks, and strips <final> tags", () => {
    const raw =
      '{"type":"thinking","thinking":"first thought with } brace"}\n' +
      "<think>second thought</think><final>Visible answer</final>";
    expect(parseAssistantTaggedText(raw)).toEqual({
      text: "Visible answer",
      reasoning: ["first thought with } brace", "second thought"],
    });
  });

  it("handles nested and unclosed <think> tags and partial trailing openings", () => {
    expect(parseAssistantTaggedText("Before <think>outer <think>inner</think> tail</think> After")).toEqual({
      text: "Before  After",
      reasoning: ["outer <think>inner</think> tail"],
    });
    expect(parseAssistantTaggedText("Answer <think>still streaming")).toEqual({
      text: "Answer",
      reasoning: ["still streaming"],
    });
    expect(parseAssistantTaggedText("Answer <thi")).toEqual({
      text: "Answer",
      reasoning: [],
    });
  });

  it("strips complete and streaming artifact blocks, chat-attachments, and NO_REPLY", () => {
    expect(
      sanitizeAssistantText(
        'Intro :::artifact{id="1"}body::: middle <chat-attachments>img1</chat-attachments> :::artifact{id="2"}streaming',
      ),
    ).toBe("Intro  middle");
    expect(sanitizeAssistantText("NO_RE")).toBe("");
    expect(isSilentReplyStreamingPrefix("NO_")).toBe(true);
    expect(isSilentReplyStreamingPrefix("normal")).toBe(false);
  });

  // Timing-safe linear-time regression tests (no wall-clock bounds):
  // 1) Structural guard verifies none of the quadratic backtracking patterns remain.
  // 2) Functional tests exercise large repeated-unclosed inputs and assert exact results.
  it("contains no quadratic unclosed-delimiter regex patterns", () => {
    const source = readFileSync(path.resolve(__dirname, "../lib/sanitize-text.ts"), "utf8");
    expect(source).not.toContain(":::artifact\\{[^}]*\\}[\\s\\S]*?:::");
    expect(source).not.toContain(":::artifact\\{[^}]*\\}[\\s\\S]*");
    expect(source).not.toContain("[\\s\\S]*?<\\s*\\/\\s*think");
    expect(source).not.toContain("<chat-attachments>[\\s\\S]*?<\\/chat-attachments>");
    expect(source).not.toContain('[^}]*"thinking"');
  });

  it("handles repeated unclosed artifact, think, chat-attachments, and thinking-JSON openings cleanly", () => {
    const unclosedArtifactBrace = ":::artifact{".repeat(25_000);
    expect(sanitizeAssistantText(unclosedArtifactBrace)).toBe(unclosedArtifactBrace);

    const unclosedArtifactBlock = `keep ${":::artifact{a} ".repeat(25_000)}`;
    // Each pair of openings closes the previous block via the next `:::`, leaving the last open stripped.
    expect(sanitizeAssistantText(unclosedArtifactBlock)).toMatch(/^keep/);

    const repeatedThink = `prefix ${"<think>".repeat(25_000)}tail`;
    expect(parseAssistantTaggedText(repeatedThink)).toEqual({
      text: "prefix",
      reasoning: [`${"<think>".repeat(24_999)}tail`],
    });

    const unclosedAttachments = "<chat-attachments>".repeat(25_000);
    expect(sanitizeAssistantText(unclosedAttachments)).toBe(unclosedAttachments);

    const unclosedJsonThinking = '{"type":"thinking"'.repeat(25_000);
    expect(parseAssistantTaggedText(unclosedJsonThinking)).toEqual({
      text: unclosedJsonThinking,
      reasoning: [],
    });
  });
});

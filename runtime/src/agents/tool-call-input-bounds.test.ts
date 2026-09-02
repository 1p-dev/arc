import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  MAX_PERSISTED_TOOL_CALL_INPUT_CHARS,
  capToolCallInputSize,
} from "./tool-call-input-bounds.js";

function assistantWithToolCall(input: unknown, type = "toolCall"): AgentMessage {
  return {
    role: "assistant",
    content: [
      { type: "text", text: "writing the file" },
      { type, id: "call_1", name: "workspace_write_file", input },
    ],
  } as unknown as AgentMessage;
}

function toolCallBlock(message: AgentMessage): Record<string, unknown> {
  const content = (message as { content: unknown[] }).content;
  return content[1] as Record<string, unknown>;
}

describe("capToolCallInputSize", () => {
  it("returns the identical object when every argument is within the limit", () => {
    const message = assistantWithToolCall({ path: "notes.md", content: "hello" });
    expect(capToolCallInputSize(message)).toBe(message);
  });

  it("leaves a value exactly at the limit untouched", () => {
    const exact = "a".repeat(MAX_PERSISTED_TOOL_CALL_INPUT_CHARS);
    const message = assistantWithToolCall({ path: "a.md", content: exact });

    const result = capToolCallInputSize(message);

    expect(result).toBe(message);
    expect((toolCallBlock(result).input as { content: string }).content).toBe(exact);
  });

  it("stores a value one byte over the limit by reference", () => {
    const over = "a".repeat(MAX_PERSISTED_TOOL_CALL_INPUT_CHARS + 1);
    const message = assistantWithToolCall({ path: "a.md", content: over });

    const result = capToolCallInputSize(message);
    const stored = (toolCallBlock(result).input as { content: string }).content;

    expect(result).not.toBe(message);
    expect(stored.length).toBeLessThan(over.length);
    expect(stored).toContain("stored by reference");
    expect(stored).toContain(`${MAX_PERSISTED_TOOL_CALL_INPUT_CHARS + 1} bytes`);
  });

  it("records a sha256 of the full value so the reference is verifiable", () => {
    const payload = "z".repeat(MAX_PERSISTED_TOOL_CALL_INPUT_CHARS + 100);
    const expected = createHash("sha256").update(payload, "utf-8").digest("hex");

    const result = capToolCallInputSize(assistantWithToolCall({ content: payload }));

    expect((toolCallBlock(result).input as { content: string }).content).toContain(
      `sha256:${expected}`,
    );
  });

  it("keeps a readable leading preview of the elided value", () => {
    const payload = `HEADER-MARKER${"x".repeat(MAX_PERSISTED_TOOL_CALL_INPUT_CHARS)}`;
    const result = capToolCallInputSize(assistantWithToolCall({ content: payload }));

    expect((toolCallBlock(result).input as { content: string }).content).toMatch(
      /^HEADER-MARKER/,
    );
  });

  it("does not disturb sibling arguments that are within the limit", () => {
    const message = assistantWithToolCall({
      path: "video/final.mp4",
      workspaceId: "ws_1",
      content: "q".repeat(MAX_PERSISTED_TOOL_CALL_INPUT_CHARS + 1),
    });

    const input = toolCallBlock(capToolCallInputSize(message)).input as Record<string, string>;

    expect(input.path).toBe("video/final.mp4");
    expect(input.workspaceId).toBe("ws_1");
  });

  it("bounds nested and array-held values", () => {
    const big = "n".repeat(MAX_PERSISTED_TOOL_CALL_INPUT_CHARS + 1);
    const message = assistantWithToolCall({ edits: [{ new_string: big }] });

    const input = toolCallBlock(capToolCallInputSize(message)).input as {
      edits: Array<{ new_string: string }>;
    };

    expect(input.edits[0].new_string).toContain("stored by reference");
  });

  it("covers the arguments field and the toolUse/functionCall block shapes", () => {
    const big = "m".repeat(MAX_PERSISTED_TOOL_CALL_INPUT_CHARS + 1);
    for (const type of ["toolCall", "toolUse", "functionCall"]) {
      const message = {
        role: "assistant",
        content: [{ type, id: "c", name: "write", arguments: { content: big } }],
      } as unknown as AgentMessage;

      const block = (
        capToolCallInputSize(message) as unknown as { content: Array<Record<string, unknown>> }
      ).content[0];

      expect((block.arguments as { content: string }).content).toContain("stored by reference");
    }
  });

  it("ignores non-assistant messages and non-tool-call blocks", () => {
    const big = "p".repeat(MAX_PERSISTED_TOOL_CALL_INPUT_CHARS + 1);
    const toolResult = {
      role: "toolResult",
      content: [{ type: "text", text: big }],
    } as unknown as AgentMessage;
    const plainText = {
      role: "assistant",
      content: [{ type: "text", text: big }],
    } as unknown as AgentMessage;

    expect(capToolCallInputSize(toolResult)).toBe(toolResult);
    expect(capToolCallInputSize(plainText)).toBe(plainText);
  });

  it("persists a constant-sized reference however large the argument grows", () => {
    // The guarantee is that what lands in the transcript is O(1), not O(payload).
    // Asserting equal output length across a 16x input range proves that without
    // materialising a payload the size of the ones seen in production.
    const sizes = [1, 4, 16].map((mb) => mb * 1024 * 1024);
    const lengths = sizes.map((size) => {
      const result = capToolCallInputSize(assistantWithToolCall({ content: "x".repeat(size) }));
      return ((toolCallBlock(result).input as { content: string }).content).length;
    });

    // Only the rendered byte count varies, by a digit or two -- never with the
    // payload. A 16x larger argument must not produce a meaningfully larger entry.
    expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThanOrEqual(4);
    expect(Math.max(...lengths)).toBeLessThan(2_000);
  });
});

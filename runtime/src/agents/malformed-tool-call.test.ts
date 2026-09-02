import { describe, expect, it } from "vitest";
import { detectMalformedToolCall } from "./malformed-tool-call.js";

describe("detectMalformedToolCall", () => {
  it("recognises an incomplete provider tool-call JSON stream without returning arguments", () => {
    const result = detectMalformedToolCall({
      role: "assistant",
      stopReason: "error",
      errorMessage:
        "Expected ',' or '}' after property value in JSON at position 208 (line 1 column 209)",
      content: [
        {
          type: "toolCall",
          id: "tool-1",
          name: "teammate",
          arguments: {
            action: "send",
            message: "Quiet server hums,\nmessages cross unseen wires.",
          },
          partialJson:
            '{"action":"send","message":"Quiet server hums,\\nmessages cross unseen wires.',
        },
      ],
    });

    expect(result).toEqual({
      toolName: "teammate",
      parseError: "Malformed JSON at position 208 (line 1 column 209)",
    });
    expect(result).not.toHaveProperty("arguments");
  });

  it("does not classify JSON errors without an assistant tool call", () => {
    expect(
      detectMalformedToolCall({
        role: "assistant",
        stopReason: "error",
        errorMessage: "Unexpected end of JSON input",
        content: [{ type: "text", text: "failed" }],
      }),
    ).toBeUndefined();
  });

  it("does not classify successful tool calls", () => {
    expect(
      detectMalformedToolCall({
        role: "assistant",
        stopReason: "toolUse",
        errorMessage: "Unexpected end of JSON input",
        content: [{ type: "toolCall", name: "teammate", partialJson: "{" }],
      }),
    ).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import { classifyLLMError, describeLLMError } from "@/lib/llm-error-classifier";

// The exact string the gateway surfaced for the bug this work fixes: a
// tool_result block with no matching tool_use. It arrives with backticks around
// the tokens, which is why we strip them before matching.
const TOOL_RESULT_MISMATCH =
  "LLM request rejected: messages.4.content.0: unexpected `tool_use_id` found in " +
  "`tool_result` blocks: toolu01LeqVc3y66AjiNpAbtJ2w11. Each `tool_result` block must " +
  "have a corresponding `tool_use` block in the previous message.";

describe("classifyLLMError — transcript corruption", () => {
  it("classifies the tool_result/tool_use mismatch (the screenshot error)", () => {
    expect(classifyLLMError(TOOL_RESULT_MISMATCH)?.type).toBe("transcript_corrupt");
  });

  it("classifies the inverse tool_use-without-tool_result mismatch", () => {
    const raw =
      "messages.7: `tool_use` ids were found without `tool_result` blocks immediately " +
      "after: toolu_abc. Each `tool_use` block must have a corresponding `tool_result` block.";
    expect(classifyLLMError(raw)?.type).toBe("transcript_corrupt");
  });

  it("classifies the gateway's already-rewritten corruption copies", () => {
    expect(classifyLLMError("Session history looks corrupted (tool call input missing). Use /new.")?.type)
      .toBe("transcript_corrupt");
    expect(classifyLLMError("Message ordering conflict - please try again.")?.type)
      .toBe("transcript_corrupt");
    expect(classifyLLMError("400: roles must alternate between user and assistant")?.type)
      .toBe("transcript_corrupt");
  });

  it("does not mistake a rate-limit for corruption", () => {
    expect(classifyLLMError("API rate limit reached. Please try again later.")?.type)
      .toBe("rate_limit");
  });
});

describe("describeLLMError", () => {
  it("returns friendly copy for transcript corruption", () => {
    const category = classifyLLMError(TOOL_RESULT_MISMATCH)!;
    const copy = describeLLMError(category);
    expect(copy?.title).toMatch(/out of sync/i);
    expect(copy?.hint).toBeTruthy();
  });

  it("leaves already-clean categories to render verbatim (returns null)", () => {
    const rate = classifyLLMError("API rate limit reached. Please try again later.")!;
    expect(describeLLMError(rate)).toBeNull();
  });
});

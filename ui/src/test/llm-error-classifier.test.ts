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

describe("classifyLLMError — overloaded", () => {
  // The exact string the user reported: a 529 server overload that upstream
  // copy labels "· Rate limited", with the "(not your usage limit)" hint.
  const OVERLOADED =
    "API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited";

  it("classifies the 529 overload as overloaded, not rate_limit", () => {
    expect(classifyLLMError(OVERLOADED)?.type).toBe("overloaded");
  });

  it("classifies the bare overloaded_error / 529 shapes", () => {
    expect(classifyLLMError('{"type":"overloaded_error","message":"busy"}')?.type)
      .toBe("overloaded");
    expect(classifyLLMError("Error 529: Overloaded")?.type).toBe("overloaded");
    expect(classifyLLMError("The AI service is temporarily overloaded.")?.type)
      .toBe("overloaded");
  });

  it("still classifies a genuine rate limit as rate_limit", () => {
    expect(classifyLLMError("API rate limit reached. Please try again later.")?.type)
      .toBe("rate_limit");
  });

  it("describeLLMError gives friendly, non-blaming copy and detects the provider", () => {
    const cat = classifyLLMError("Anthropic is temporarily overloaded, try again shortly.")!;
    expect(cat.type === "overloaded" && cat.provider).toBe("anthropic");
    const copy = describeLLMError(cat);
    expect(copy?.title).toMatch(/anthropic is busy/i);
    expect(copy?.hint).toMatch(/not your usage limit/i);
  });
});

describe("classifyLLMError — aborts", () => {
  it("classifies the bare SDK abort string as aborted, not timeout", () => {
    const cat = classifyLLMError("Request was aborted.");
    expect(cat?.type).toBe("aborted");
  });

  it("classifies the gateway interrupt notice and extracts the reason", () => {
    const userStop = classifyLLMError("[Response interrupted by user]");
    expect(userStop?.type).toBe("aborted");
    expect(userStop?.type === "aborted" && userStop.reason).toMatch(/stopped/i);

    const tagged = classifyLLMError("[Response interrupted: A fallback model timed out.]");
    expect(tagged?.type === "aborted" && tagged.reason).toBe("A fallback model timed out.");
  });

  it("maps the structured carrier slug to human copy", () => {
    const cat = classifyLLMError("aborted: candidate_timeout (120000ms)");
    expect(cat?.type === "aborted" && cat.reason).toMatch(/fallback model/i);
  });

  it("describeLLMError surfaces the abort reason as the title", () => {
    const cat = classifyLLMError("[Response interrupted: The connection dropped.]")!;
    expect(describeLLMError(cat)?.title).toBe("The connection dropped.");
  });

  it("still classifies real timeouts as timeout", () => {
    expect(classifyLLMError("connection timed out")?.type).toBe("timeout");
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

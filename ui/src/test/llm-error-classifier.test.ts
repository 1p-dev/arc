import { describe, expect, it } from "vitest";
import {
  classifyLLMError,
  describeLLMError,
  isProviderSideFailure,
  parseModelFailureSummary,
  parseTerminalModelFailure,
} from "@/lib/llm-error-classifier";

// The exact string the runtime surfaced for the bug this work fixes: a
// tool_result block with no matching tool_use. It arrives with backticks around
// the tokens, which is why we strip them before matching.
const TOOL_RESULT_MISMATCH =
  "LLM request rejected: messages.4.content.0: unexpected `tool_use_id` found in " +
  "`tool_result` blocks: toolu01LeqVc3y66AjiNpAbtJ2w11. Each `tool_result` block must " +
  "have a corresponding `tool_use` block in the previous message.";

describe("parseModelFailureSummary", () => {
  it("preserves every provider and model error in runtime order", () => {
    const raw =
      "All models failed (4): " +
      "openai-codex/gpt-5.6-terra: API Error: server is overloaded (overloaded) | " +
      "anthropic/claude-opus-4-8: OAuth token refresh failed (auth) | " +
      "anthropic/claude-opus-4-7: Account is on cooldown (auth) | " +
      "anthropic/claude-opus-4-6: No working account (auth)";

    expect(parseModelFailureSummary(raw)).toEqual({
      count: 4,
      attempts: [
        {
          provider: "openai-codex",
          model: "gpt-5.6-terra",
          error: "API Error: server is overloaded (overloaded)",
        },
        {
          provider: "anthropic",
          model: "claude-opus-4-8",
          error: "OAuth token refresh failed (auth)",
        },
        {
          provider: "anthropic",
          model: "claude-opus-4-7",
          error: "Account is on cooldown (auth)",
        },
        {
          provider: "anthropic",
          model: "claude-opus-4-6",
          error: "No working account (auth)",
        },
      ],
    });
  });

  it("rejects incomplete summaries instead of dropping an attempt", () => {
    expect(parseModelFailureSummary("All models failed (2): openai/gpt-5: overloaded"))
      .toBeNull();
  });
});

describe("parseTerminalModelFailure", () => {
  it("accepts the runtime's safe presentation contract", () => {
    expect(
      parseTerminalModelFailure({
        reason: "auth",
        provider: "anthropic",
        title: "Anthropic connection expired",
        message: "Reconnect Anthropic under Admin → Accounts.",
        action: { label: "Reconnect provider", path: "/admin/accounts" },
        attempts: [
          {
            provider: "anthropic",
            model: "claude-test",
            error: "401 invalid oauth token",
            reason: "auth",
          },
        ],
        availableProviders: [],
      }),
    ).toMatchObject({
      reason: "auth",
      action: { path: "/admin/accounts" },
      attempts: [{ provider: "anthropic", reason: "auth" }],
    });
  });

  it("keeps a card's https and in-app links and drops any other", () => {
    const parsed = parseTerminalModelFailure({
      reason: "rate_limit",
      title: "Your free Player One AI is used up",
      message: "Connect your own AI to carry on now, or buy a plan.",
      action: { label: "Connect your own AI", path: "/admin/accounts" },
      links: [
        { label: "Buy a plan", href: "https://1p.dev/buy" },
        { label: "Accounts", href: "/admin/accounts" },
        { label: "Plain", href: "http://1p.dev/buy" },
        { label: "Script", href: "javascript:alert(1)" },
        { label: "Elsewhere", href: "//evil.example/buy" },
        { label: "Backslash", href: "/\\evil.example/buy" },
        { label: "Tab", href: "/\t/evil.example/buy" },
        { label: "Dots", href: "/x/..//evil.example/buy" },
        { label: "Models", href: "/admin/x/../models" },
      ],
      attempts: [],
    });
    expect(parsed?.links).toEqual([
      { label: "Buy a plan", href: "https://1p.dev/buy" },
      { label: "Accounts", href: "/admin/accounts" },
      { label: "Models", href: "/admin/models" },
    ]);
  });

  it("rejects unsafe action paths", () => {
    expect(
      parseTerminalModelFailure({
        reason: "auth",
        title: "Expired",
        message: "Reconnect.",
        action: { label: "Reconnect", path: "https://example.com" },
        attempts: [],
      }),
    ).toBeNull();
  });

  it("preserves resetAt and attempt until timestamps for local-time formatting", () => {
    const resetAt = Date.parse("2026-12-20T21:46:00.000Z");
    const parsed = parseTerminalModelFailure({
      reason: "rate_limit",
      provider: "openai",
      title: "OpenAI usage limit reached",
      message: "Wait for OpenAI to reset at 21:46 UTC, or switch to another connected provider.",
      resetAt,
      action: { label: "Review providers", path: "/admin/accounts" },
      attempts: [
        {
          provider: "openai",
          model: "gpt-6-luna",
          error: "rate limited",
          reason: "rate_limit",
          until: resetAt,
        },
      ],
    });
    expect(parsed?.resetAt).toBe(resetAt);
    expect(parsed?.attempts[0]?.until).toBe(resetAt);
  });

  it("preserves drain refusal facts on attempts and ignores non-boolean values", () => {
    const parsed = parseTerminalModelFailure({
      reason: "gateway_restarting",
      title: "Arc is stopping",
      message: "It can't take new messages right now. Send it again when Arc is running.",
      action: { label: "Back to the chat", path: "/" },
      attempts: [
        {
          provider: "sample-provider",
          model: "sample-model",
          error: "Gateway is draining",
          reason: "gateway_restarting",
          drainCause: "stop",
          messageHeld: false,
          nothingRan: true,
        },
        {
          provider: "sample-provider",
          model: "sample-model",
          error: "Gateway is draining",
          reason: "gateway_restarting",
          drainCause: 42,
          messageHeld: "no",
          nothingRan: "yes",
        },
      ],
    });
    expect(parsed?.attempts[0]).toMatchObject({
      drainCause: "stop",
      messageHeld: false,
      nothingRan: true,
    });
    expect(parsed?.attempts[1]?.drainCause).toBeUndefined();
    expect(parsed?.attempts[1]?.messageHeld).toBeUndefined();
    expect(parsed?.attempts[1]?.nothingRan).toBeUndefined();
  });
});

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

  it("classifies the runtime's already-rewritten corruption copies", () => {
    expect(classifyLLMError("Session history looks corrupted (tool call input missing). Start a new chat to carry on.")?.type)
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

  it("classifies the runtime's transient-throttle copy as overloaded (provider-side)", () => {
    // The runtime rewrites Anthropic's bare "Rate limited" throttle to this copy;
    // the UI must read it as an overload (provider busy), not the user's limit, so
    // the "Arc is working" reassurance and a calm retry treatment apply.
    const msg =
      "⚠️ The provider is temporarily limiting requests (not your usage limit). Please try again in a moment.";
    const cat = classifyLLMError(msg);
    expect(cat?.type).toBe("overloaded");
    expect(isProviderSideFailure(cat)).toBe(true);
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

  it("classifies the runtime interrupt notice and extracts the reason", () => {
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

describe("classifyLLMError — detail-less run failure (run_incomplete)", () => {
  // Retain compatibility with older client-only fallback copy while the
  // durable runtime entry uses the final string below.
  const FALLBACKS = [
    "The agent run failed. The server session activity is `failed`, but no detailed lifecycle error reached this browser.",
    "The agent run failed. The server session status is `failed`, but no detailed lifecycle error reached this browser.",
    "The agent run failed. No detailed error was included in the lifecycle event.",
    "The agent run failed. No detailed error was included in the session event.",
  ];

  it("classifies every detail-less run-failure fallback as run_incomplete", () => {
    for (const raw of FALLBACKS) {
      expect(classifyLLMError(raw)?.type).toBe("run_incomplete");
    }
  });

  it("offers compact continuation copy rather than blaming the provider", () => {
    const cat = classifyLLMError(FALLBACKS[0])!;
    const copy = describeLLMError(cat);
    expect(copy).toEqual({ title: "Response didn't finish", hint: undefined });
  });

  it("is NOT treated as a provider-side failure (Player One may be the transient cause)", () => {
    expect(isProviderSideFailure(classifyLLMError(FALLBACKS[0]))).toBe(false);
  });

  it("a real provider error with detail still classifies normally, not run_incomplete", () => {
    expect(classifyLLMError("API rate limit reached. Please try again later.")?.type).toBe("rate_limit");
  });

  it("classifies the runtime's persisted run-incomplete entry text (cross-layer contract)", () => {
    // The runtime now persists a `run-incomplete` system entry with this exact
    // text; the UI must map it to run_incomplete so the card + Continue render.
    expect(classifyLLMError("The agent run failed. No detailed error was captured.")?.type).toBe(
      "run_incomplete",
    );
  });
});

describe("isProviderSideFailure", () => {
  it("is true for failures we can pin on the model/provider while Player One is up", () => {
    const providerCases = [
      "API rate limit reached. Please try again later.", // rate_limit
      "Anthropic is temporarily overloaded, try again shortly.", // overloaded
      "You're out of extra usage. Add more at https://example.com", // quota_exhausted
      "401 Unauthorized: invalid api key", // auth
      "connection timed out", // timeout
      "Error: the model returned an unexpected response", // model_error
    ];
    for (const raw of providerCases) {
      expect(isProviderSideFailure(classifyLLMError(raw))).toBe(true);
    }
  });

  it("is false for PlayerOne/session-side, intentional, or unattributable failures", () => {
    expect(isProviderSideFailure(classifyLLMError(TOOL_RESULT_MISMATCH))).toBe(false); // transcript_corrupt
    expect(isProviderSideFailure(classifyLLMError("[Response interrupted by user]"))).toBe(false); // aborted
    expect(isProviderSideFailure(classifyLLMError("maximum context length exceeded"))).toBe(false); // context_overflow
    expect(isProviderSideFailure(null)).toBe(false); // unclassified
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

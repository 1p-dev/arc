import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  BILLING_ERROR_USER_MESSAGE,
  formatBillingErrorMessage,
  formatAssistantErrorText,
  formatCompactionFailureReason,
  getApiErrorPayloadFingerprint,
  formatRawAssistantErrorForUi,
  isRawApiErrorPayload,
} from "./pi-embedded-helpers.js";
import { isTransientProviderLimitMessage } from "./pi-embedded-helpers/failover-matches.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";

describe("formatAssistantErrorText", () => {
  const makeAssistantError = (errorMessage: string): AssistantMessage =>
    makeAssistantMessageFixture({
      errorMessage,
      content: [{ type: "text", text: errorMessage }],
    });

  it("returns a friendly message for context overflow", () => {
    const msg = makeAssistantError("request_too_large");
    expect(formatAssistantErrorText(msg)).toContain("Context overflow");
  });
  it("returns context overflow for Anthropic 'Request size exceeds model context window'", () => {
    // This is the new Anthropic error format that wasn't being detected.
    // Without the fix, this falls through to the invalidRequest regex and returns
    // "LLM request rejected: Request size exceeds model context window"
    // instead of the context overflow message, preventing auto-compaction.
    const msg = makeAssistantError(
      '{"type":"error","error":{"type":"invalid_request_error","message":"Request size exceeds model context window"}}',
    );
    expect(formatAssistantErrorText(msg)).toContain("Context overflow");
  });
  it("returns context overflow for Kimi 'model token limit' errors", () => {
    const msg = makeAssistantError(
      "error, status code: 400, message: Invalid request: Your request exceeded model token limit: 262144 (requested: 291351)",
    );
    expect(formatAssistantErrorText(msg)).toContain("Context overflow");
  });
  it("returns context overflow for Ollama 'prompt too long' errors (#34005)", () => {
    const msg = makeAssistantError(
      'Ollama API error 400: {"StatusCode":400,"Status":"400 Bad Request","error":"prompt too long; exceeded max context length by 4 tokens"}',
    );
    expect(formatAssistantErrorText(msg)).toContain("Context overflow");
  });
  it("returns a reasoning-required message for mandatory reasoning endpoint errors", () => {
    const msg = makeAssistantError("400 Reasoning is mandatory for this endpoint and cannot be disabled.");
    const result = formatAssistantErrorText(msg);
    expect(result).toContain("Reasoning is required");
    expect(result).toContain("/think minimal");
    expect(result).not.toContain("Context overflow");
  });
  it("surfaces the provider reason for max_tokens output-limit refusals instead of context overflow", () => {
    const anthropicStyle = makeAssistantError(
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 177658 > 128000, which is the maximum allowed number of output tokens for claude-haiku-5-5"}}',
    );
    expect(formatAssistantErrorText(anthropicStyle)).toBe(
      "LLM request rejected: max_tokens: 177658 > 128000, which is the maximum allowed number of output tokens for claude-haiku-5-5",
    );

    const openAiStyle = makeAssistantError(
      '400 {"error":{"message":"max_tokens: 177658 > 128000, which is the maximum allowed number of output tokens for claude-haiku-5-5","type":"invalid_request_error"}}',
    );
    expect(formatAssistantErrorText(openAiStyle)).toBe(
      "HTTP 400 invalid_request_error: max_tokens: 177658 > 128000, which is the maximum allowed number of output tokens for claude-haiku-5-5",
    );
  });
  it("returns a friendly message for Anthropic role ordering", () => {
    const msg = makeAssistantError('messages: roles must alternate between "user" and "assistant"');
    expect(formatAssistantErrorText(msg)).toContain("Message ordering conflict");
  });
  it("returns a friendly message for Anthropic overload errors", () => {
    const msg = makeAssistantError(
      '{"type":"error","error":{"details":null,"type":"overloaded_error","message":"Overloaded"},"request_id":"req_123"}',
    );
    expect(formatAssistantErrorText(msg)).toBe(
      "The AI service is temporarily overloaded. Please try again in a moment.",
    );
  });
  it("returns a recovery hint when tool call input is missing", () => {
    const msg = makeAssistantError("tool_use.input: Field required");
    const result = formatAssistantErrorText(msg);
    expect(result).toContain("Session history looks corrupted");
    expect(result).toContain("Start a new chat");
    // There is no typed `/new` to point anybody at any more.
    expect(result).not.toMatch(/\/(new|reset)\b/);
  });
  it("handles JSON-wrapped role errors", () => {
    const msg = makeAssistantError('{"error":{"message":"400 Incorrect role information"}}');
    const result = formatAssistantErrorText(msg);
    expect(result).toContain("Message ordering conflict");
    expect(result).not.toContain("400");
  });
  it("suppresses raw error JSON payloads that are not otherwise classified", () => {
    const msg = makeAssistantError('{"type":"error","error":{"message":"Something exploded","type":"server_error"}}');
    expect(formatAssistantErrorText(msg)).toBe("LLM error server_error: Something exploded");
  });
  it("returns a friendly billing message for credit balance errors", () => {
    const msg = makeAssistantError("Your credit balance is too low to access the Anthropic API.");
    const result = formatAssistantErrorText(msg);
    expect(result).toBe(BILLING_ERROR_USER_MESSAGE);
  });
  it("returns a friendly billing message for HTTP 402 errors", () => {
    const msg = makeAssistantError("HTTP 402 Payment Required");
    const result = formatAssistantErrorText(msg);
    expect(result).toBe(BILLING_ERROR_USER_MESSAGE);
  });
  it("returns a friendly billing message for insufficient credits", () => {
    const msg = makeAssistantError("insufficient credits");
    const result = formatAssistantErrorText(msg);
    expect(result).toBe(BILLING_ERROR_USER_MESSAGE);
  });
  it("includes provider and assistant model in billing message when provider is given", () => {
    const msg = makeAssistantError("insufficient credits");
    const result = formatAssistantErrorText(msg, { provider: "Anthropic" });
    expect(result).toBe(formatBillingErrorMessage("Anthropic", "test-model"));
    expect(result).toContain("Anthropic");
    expect(result).not.toContain("API provider");
  });
  it("uses the active assistant model for billing message context", () => {
    const msg = makeAssistantError("insufficient credits");
    msg.model = "claude-3-5-sonnet";
    const result = formatAssistantErrorText(msg, { provider: "Anthropic" });
    expect(result).toBe(formatBillingErrorMessage("Anthropic", "claude-3-5-sonnet"));
  });
  it("returns generic billing message when provider is not given", () => {
    const msg = makeAssistantError("insufficient credits");
    const result = formatAssistantErrorText(msg);
    expect(result).toContain("API provider");
    expect(result).toBe(BILLING_ERROR_USER_MESSAGE);
  });
  it("replaces a revoked Codex OAuth error with reconnect guidance", () => {
    const raw = "Encountered invalidated oauth token for user, failing request";
    const result = formatAssistantErrorText(makeAssistantError(raw), {
      provider: "openai-codex",
    });
    expect(result).toBe(
      "ChatGPT sign-in is no longer valid because its OAuth token was revoked. Reconnect this ChatGPT account under Admin → Accounts & Pools.",
    );
    expect(result).not.toContain(raw);
  });
  it("replaces a general provider auth error with transient copy, not a reconnect claim", () => {
    // A bare 401 proves one dispatch failed, not that the sign-in is dead --
    // and the platform attempts the refresh itself (#498/#499). Reconnect
    // guidance stays reserved for provider-stated permanence and terminal
    // refresh evidence.
    const raw = '401 {"error":{"message":"invalid oauth token"}}';
    const result = formatAssistantErrorText(makeAssistantError(raw), {
      provider: "anthropic",
    });
    expect(result).toBe(
      "Authentication failed for anthropic; its sign-in refreshes automatically. If this repeats, check Admin → Accounts & Pools.",
    );
    expect(result).not.toContain(raw);
  });
  it("replaces a missing-model error with model settings guidance", () => {
    const raw = '403 "The model claude-missing is not available in your region."';
    const result = formatAssistantErrorText(makeAssistantError(raw), {
      provider: "anthropic",
      model: "claude-missing",
    });
    expect(result).toBe(
      "anthropic/claude-missing is not available. Choose another model under Admin → Routing & Models.",
    );
    expect(result).not.toContain(raw);
  });
  it("returns a friendly message for rate limit errors", () => {
    const msg = makeAssistantError("429 rate limit reached");
    expect(formatAssistantErrorText(msg)).toContain("rate limit reached");
  });

  it("reports Anthropic's bare rate_limit_error / 'Rate limited' as a transient throttle, not the user's limit", () => {
    // The exact raw Anthropic returned during a high-demand throttle on the
    // OAuth path: a bare rate_limit_error, message just "Rate limited",
    // details:null, no retry-after and no per-minute/quota numbers. It is NOT the
    // caller hitting their usage limit, so we must not say "rate limit reached".
    const msg = makeAssistantError(
      '{"type":"error","error":{"details":null,"type":"rate_limit_error","message":"Rate limited"},"request_id":"sha256:a6810d8f03ce"}',
    );
    const result = formatAssistantErrorText(msg);
    expect(result).toContain("temporarily limiting requests");
    expect(result).toContain("not your usage limit");
    expect(result).not.toContain("rate limit reached");
  });

  it("still reports a genuine rate limit (exceeded / per-minute specifics) as a rate limit", () => {
    expect(formatAssistantErrorText(makeAssistantError("429 Rate limit exceeded"))).toContain("rate limit reached");
    expect(
      formatAssistantErrorText(
        makeAssistantError(
          "Rate limit reached for gpt-4.1-mini on requests per min. Limit: 3 / min. Current: 3 / min.",
        ),
      ),
    ).toContain("rate limit reached");
  });

  it("returns a friendly message for empty stream chunk errors", () => {
    const msg = makeAssistantError("request ended without sending any chunks");
    expect(formatAssistantErrorText(msg)).toBe("LLM request timed out.");
  });

  it("returns a connection-refused message for ECONNREFUSED failures", () => {
    const msg = makeAssistantError("connect ECONNREFUSED 127.0.0.1:443 during upstream call");
    expect(formatAssistantErrorText(msg)).toBe("LLM request failed: connection refused by the provider endpoint.");
  });

  it("returns a DNS-specific message for provider lookup failures", () => {
    const msg = makeAssistantError("dial tcp: lookup api.example.com: no such host (ENOTFOUND)");
    expect(formatAssistantErrorText(msg)).toBe("LLM request failed: DNS lookup for the provider endpoint failed.");
  });

  it("returns an interrupted-connection message for socket hang ups", () => {
    const msg = makeAssistantError("socket hang up");
    expect(formatAssistantErrorText(msg)).toBe("LLM request failed: network connection was interrupted.");
  });
});

describe("isTransientProviderLimitMessage", () => {
  it("is true for the bare, detail-less throttle (no exceeded/reached/specifics)", () => {
    expect(
      isTransientProviderLimitMessage(
        '{"type":"error","error":{"details":null,"type":"rate_limit_error","message":"Rate limited"},"request_id":"sha256:a6810d8f03ce"}',
      ),
    ).toBe(true);
    expect(isTransientProviderLimitMessage("Rate limited")).toBe(true);
    expect(isTransientProviderLimitMessage("Server is temporarily limiting requests (not your usage limit)")).toBe(
      true,
    );
  });

  it("is false for a genuine usage/rate limit that the caller actually hit", () => {
    expect(isTransientProviderLimitMessage("429 Rate limit exceeded")).toBe(false);
    expect(isTransientProviderLimitMessage("429 Rate limit reached")).toBe(false);
    expect(
      isTransientProviderLimitMessage(
        "Rate limit reached for gpt-4.1-mini on requests per min. Limit: 3 / min. Current: 3 / min.",
      ),
    ).toBe(false);
    expect(
      isTransientProviderLimitMessage(
        '{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}',
      ),
    ).toBe(false);
  });

  it.each([
    [
      '429: {"code":"rate_limit_exceeded","message":"API key concurrency limit reached: 1 active requests of 1 allowed."}',
    ],
    // The Gemini wire hands on the bare body, with no status in front.
    [
      '{"error":{"type":"rate_limit_error","code":"rate_limit_exceeded","message":"API key concurrency limit reached: 1 active requests of 1 allowed."}}',
    ],
    ["429 Organization-level concurrency limit reached"],
    // Example wordings, not quoted from a provider.
    ["429 Request reached max concurrency: 1"],
    ["429 Too many concurrent requests"],
    ["429 rate_limit_error: Number of concurrent connections has exceeded your rate limit"],
    ["429 Concurrent request limit exceeded"],
    ["429 You exceeded your concurrent requests limit"],
    ["429 Max concurrency reached"],
    ["429 Too many simultaneous requests"],
  ])("is true for a limit on simultaneous requests: %s", (message) => {
    expect(isTransientProviderLimitMessage(message)).toBe(true);
  });

  it.each([
    ["429 Organization-level TPD limit reached"],
    // Example wordings, not quoted from a provider.
    ["429 Usage limit reached for 5 hour. Your limit will reset at 2026-12-22 12:00:00"],
    ["429 Rate limit reached for requests"],
    ['429 API key subscription quota exhausted: "weekly" 100% of $20. Rate limit reached.'],
    ["429 rate limit: concurrency limit reached and daily quota exceeded"],
    ["429 rate limit: too many concurrent requests, 30000 tokens per minute exceeded"],
    ["429 Rate limit exceeded: 500 RPM, 10 concurrent requests"],
  ])("is false for a limit over time or in tokens, concurrency named or not: %s", (message) => {
    expect(isTransientProviderLimitMessage(message)).toBe(false);
  });

  it("does not fire on unrelated errors", () => {
    expect(isTransientProviderLimitMessage("")).toBe(false);
    expect(isTransientProviderLimitMessage("overloaded_error")).toBe(false);
    expect(isTransientProviderLimitMessage("401 unauthorized")).toBe(false);
  });
});

describe("formatCompactionFailureReason", () => {
  // The exact shapes seen leaking into "⚙️ Compaction failed: ..." lines.
  const RATE_LIMIT =
    'Summarization failed: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."},"request_id":"req_x"}';
  const OVERLOADED =
    'Turn prefix summarization failed: {"type":"error","error":{"details":null,"type":"overloaded_error","message":"Overloaded"},"request_id":"req_y"}';

  it("humanises a rate-limited summariser and never leaks the JSON payload", () => {
    const out = formatCompactionFailureReason(RATE_LIMIT);
    expect(out.toLowerCase()).toContain("rate-limited");
    expect(out).not.toContain("{");
    expect(out).not.toContain("rate_limit_error");
    expect(out).not.toContain("429");
  });

  it("humanises an overloaded summariser", () => {
    const out = formatCompactionFailureReason(OVERLOADED);
    expect(out.toLowerCase()).toContain("overloaded");
    expect(out).not.toContain("{");
    expect(out).not.toContain("overloaded_error");
  });

  it("never surfaces a raw payload for an unknown provider error", () => {
    const out = formatCompactionFailureReason(
      'Summarization failed: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
    );
    expect(out).not.toContain("{");
  });

  it("has a clean fallback for empty reasons", () => {
    expect(formatCompactionFailureReason("").toLowerCase()).toContain("summariser");
    expect(formatCompactionFailureReason(undefined).toLowerCase()).toContain("summariser");
  });

  it("passes a plain prose reason through untouched", () => {
    expect(formatCompactionFailureReason("nothing to compact")).toBe("nothing to compact");
  });
});

describe("formatRawAssistantErrorForUi", () => {
  it("renders HTTP code + type + message from Anthropic payloads", () => {
    const text = formatRawAssistantErrorForUi(
      '429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited."},"request_id":"req_123"}',
    );

    expect(text).toContain("HTTP 429");
    expect(text).toContain("rate_limit_error");
    expect(text).toContain("Rate limited.");
    expect(text).toContain("req_123");
  });

  it("renders a generic unknown error message when raw is empty", () => {
    expect(formatRawAssistantErrorForUi("")).toContain("unknown error");
  });

  it("formats plain HTTP status lines", () => {
    expect(formatRawAssistantErrorForUi("500 Internal Server Error")).toBe("HTTP 500: Internal Server Error");
  });

  it("sanitizes HTML error pages into a clean unavailable message", () => {
    const htmlError = `521 <!DOCTYPE html>
<html lang="en-US">
  <head><title>Web server is down | example.com | Cloudflare</title></head>
  <body>Ray ID: abc123</body>
</html>`;

    expect(formatRawAssistantErrorForUi(htmlError)).toBe(
      "The AI service is temporarily unavailable (HTTP 521). Please try again in a moment.",
    );
  });
});

describe("raw API error payload helpers", () => {
  it("recognizes provider-prefixed JSON payloads for observation fingerprints", () => {
    const raw =
      'Ollama API error: {"type":"error","error":{"type":"server_error","message":"Boom"},"request_id":"req_123"}';

    expect(isRawApiErrorPayload(raw)).toBe(true);
    expect(getApiErrorPayloadFingerprint(raw)).toContain("server_error");
    expect(getApiErrorPayloadFingerprint(raw)).toContain("req_123");
  });
});

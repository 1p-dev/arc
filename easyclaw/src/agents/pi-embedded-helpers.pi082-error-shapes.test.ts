import { describe, expect, it } from "vitest";
import { classifyFailoverReason, isTimeoutErrorMessage } from "./pi-embedded-helpers.js";

// Error strings introduced by pi 0.8x that did not exist under the 0.61.1 pin.
// The 2026-07-26 error-surface parity audit found both classified as nothing,
// which would silently skip the retry ladder; these tests pin the mapping.
describe("pi 0.8x error shapes", () => {
  it("classifies the bare retry-delay cap message as a rate limit", () => {
    // 0.61.1 appended the provider body (which matched on its own); the 0.82.0
    // codex path carries only this wording.
    expect(classifyFailoverReason("Server requested 65s retry delay (max: 60s)")).toBe(
      "rate_limit",
    );
    expect(classifyFailoverReason("Server requested 120s retry delay (max: 60s).")).toBe(
      "rate_limit",
    );
  });

  it("classifies a suffixed retry-delay cap by its underlying error", () => {
    // The shared provider-retry cap fires for ANY retryable status with a
    // Retry-After header and appends the body: a 5xx suffix must stay a
    // timeout, not become a rate limit.
    expect(
      classifyFailoverReason(
        "Server requested 300s retry delay (max: 60s). 503 Service Unavailable",
      ),
    ).toBe("timeout");
    expect(
      classifyFailoverReason(
        'Server requested 90s retry delay (max: 60s). 429 {"type":"rate_limit_error","message":"tokens per minute exceeded"}',
      ),
    ).toBe("rate_limit");
  });

  it("classifies truncated-stream guards as retryable timeouts", () => {
    // 0.61.1 completed silently with a truncated message; 0.8x raises instead.
    const shapes = [
      "OpenAI Responses stream ended before a terminal response event",
      "OpenAI API error: OpenAI Responses stream ended before a terminal response event",
      "openrouter stream ended without a terminal event",
      "Anthropic stream ended before message_stop",
      "Stream ended without finish_reason",
    ];
    for (const raw of shapes) {
      expect(isTimeoutErrorMessage(raw), raw).toBe(true);
      expect(classifyFailoverReason(raw), raw).toBe("timeout");
    }
  });

  it("parses the status out of the 0.8x openai error wrappers", () => {
    // Completions now emits "NNN: {json body}" (colon straight after the
    // status); Responses wraps as "OpenAI API error (NNN): ...". Both must
    // keep classifying transient 5xx as timeout via the leading status.
    expect(
      classifyFailoverReason(
        '500: {"message":"The server had an error while processing your request. Sorry about that!","type":"server_error","param":null,"code":null}',
      ),
    ).toBe("timeout");
    expect(classifyFailoverReason("OpenAI API error (502): 502 status code (no body)")).toBe(
      "timeout",
    );
    expect(classifyFailoverReason("OpenAI API error (529): overloaded")).toBe("overloaded");
  });

  it("classifies the runner's own no-usable-account sentence to its own reason, not auth or unknown", () => {
    // Operator's mai card (2026-08-21): this sentence reached the explainer as
    // `unknown` ("failed", no cause, generic remedy).
    expect(
      classifyFailoverReason(
        "No available auth profile for moonshot (all in cooldown or unavailable).",
      ),
    ).toBe("no_usable_account");
    // The usage-limit variant keeps its truthful rate_limit classification.
    expect(
      classifyFailoverReason(
        "No available auth profile for moonshot (all in cooldown or unavailable). moonshot usage limit reached on Default, resets in 2 hours.",
      ),
    ).toBe("rate_limit");
  });

  it("classifies status-less Codex revoked OAuth errors as permanent auth", () => {
    const shapes = [
      "Encountered invalidated oauth token for user, failing request",
      "Codex error: Encountered invalidated oauth token for user, failing request",
      '{"error":{"code":"token_revoked","message":"Request failed"}}',
      '{"error":{"code":"token_invalidated","message":"Request failed"}}',
      "Your authentication token has been invalidated. Please try signing in again.",
      "Your access token could not be refreshed because your refresh token was revoked.",
    ];
    for (const raw of shapes) {
      expect(classifyFailoverReason(raw), raw).toBe("auth_permanent");
    }

    expect(classifyFailoverReason("OAuth token refresh failed")).toBe("auth");
    expect(classifyFailoverReason("invalid token")).toBe("auth");
    expect(classifyFailoverReason("The request was invalidated by a schema check")).toBeNull();
  });
});

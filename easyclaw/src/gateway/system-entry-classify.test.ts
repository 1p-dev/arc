import { describe, expect, it } from "vitest";
import { classifyErrorToSystemEntry } from "./system-entry-classify.js";
import type { SystemEntryType, SystemSeverity } from "../sessions/system-entry.js";

describe("classifyErrorToSystemEntry", () => {
  const cases: Array<{ raw: string; type: SystemEntryType; severity: SystemSeverity }> = [
    { raw: "429 Too Many Requests: rate limit reached", type: "rate-limit", severity: "warn" },
    {
      raw: '{"type":"overloaded_error","message":"Overloaded"}',
      type: "overloaded",
      severity: "warn",
    },
    {
      // Anthropic's bare transient throttle: a rate_limit_error / "Rate limited"
      // with no specifics is a provider-side capacity limit, not the caller's
      // usage limit, so it classifies as overloaded (retryable) -- not rate-limit.
      raw: '{"type":"error","error":{"details":null,"type":"rate_limit_error","message":"Rate limited"},"request_id":"req"}',
      type: "overloaded",
      severity: "warn",
    },
    {
      // The canonical humanised copy we emit for that throttle.
      raw: "⚠️ The provider is temporarily limiting requests (not your usage limit). Please try again in a moment.",
      type: "overloaded",
      severity: "warn",
    },
    { raw: "402 payment required: insufficient credits", type: "billing", severity: "error" },
    { raw: "401 Unauthorized: invalid api key", type: "auth", severity: "error" },
    { raw: "Request timed out: deadline exceeded", type: "timeout", severity: "warn" },
    {
      raw: "503 <html><head><title>503</title></head><body>cloudflare</body></html>",
      type: "transport",
      severity: "warn",
    },
    { raw: "something totally unexpected blew up", type: "api-error", severity: "error" },
  ];

  for (const { raw, type, severity } of cases) {
    it(`classifies ${type}`, () => {
      const result = classifyErrorToSystemEntry(raw, { provider: "anthropic", model: "claude-x" });
      expect(result.type).toBe(type);
      expect(result.severity).toBe(severity);
      expect(result.rollupKey).toBe(`anthropic:${type}`);
      expect(result.data.rawError).toBe(raw.trim());
      expect(result.data.provider).toBe("anthropic");
    });
  }

  it("captures the leading http status in data", () => {
    const result = classifyErrorToSystemEntry("429 rate limit reached");
    expect(result.data.httpStatus).toBe(429);
  });

  it("omits provider from rollupKey when unknown", () => {
    const result = classifyErrorToSystemEntry("429 rate limit reached");
    expect(result.rollupKey).toBe("rate-limit");
    expect(result.data.provider).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import type { SystemEntryType, SystemSeverity } from "../sessions/system-entry.js";
import {
  classifyErrorToSystemEntry,
  classifyRunErrorToSystemEntry,
} from "./system-entry-classify.js";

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

  it("classifies a revoked Codex OAuth token as actionable auth", () => {
    const raw = "Encountered invalidated oauth token for user, failing request";
    const result = classifyErrorToSystemEntry(raw, {
      provider: "openai-codex",
      model: "gpt-test",
    });
    expect(result.type).toBe("auth");
    expect(result.severity).toBe("error");
    expect(result.text).toContain("ChatGPT sign-in is no longer valid");
    expect(result.text).toContain("Settings → Providers");
    expect(result.text).not.toContain(raw);
    expect(result.data.rawError).toBe(raw);
    expect(classifyErrorToSystemEntry(result.text).type).toBe("auth");
  });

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

describe("classifyRunErrorToSystemEntry", () => {
  it("maps a detail-less failure to a run-incomplete entry the UI renders as 'continue'", () => {
    const r = classifyRunErrorToSystemEntry(undefined, {
      provider: "anthropic",
      model: "claude-x",
    });
    expect(r.type).toBe("run-incomplete");
    expect(r.severity).toBe("warn");
    // Phrasing the web UI's classifier maps to its run_incomplete category.
    expect(r.text.toLowerCase()).toContain("agent run failed");
    expect(r.text.toLowerCase()).toContain("no detailed");
    expect(r.rollupKey).toBe("anthropic:run-incomplete");
    expect(r.data.provider).toBe("anthropic");
  });

  it("treats empty / whitespace error text as detail-less", () => {
    expect(classifyRunErrorToSystemEntry("   ").type).toBe("run-incomplete");
    expect(classifyRunErrorToSystemEntry("").rollupKey).toBe("run-incomplete");
  });

  it("delegates to classifyErrorToSystemEntry when a detail is present", () => {
    expect(classifyRunErrorToSystemEntry("429 rate limit reached").type).toBe("rate-limit");
    expect(
      classifyRunErrorToSystemEntry('{"type":"overloaded_error","message":"Overloaded"}').type,
    ).toBe("overloaded");
  });

  it("uses structured terminal model failure copy while preserving raw diagnostics", () => {
    const rawError = "All models failed (1): anthropic/claude-test: 401 invalid oauth token (auth)";
    const modelFailure = {
      reason: "auth" as const,
      provider: "anthropic",
      title: "Anthropic connection expired",
      message: "Reconnect Anthropic under Settings → Providers.",
      action: { label: "Reconnect provider", path: "/admin/providers" as const },
      attempts: [
        {
          provider: "anthropic",
          model: "claude-test",
          error: "401 invalid oauth token",
          reason: "auth" as const,
        },
      ],
      availableProviders: [],
      trace: [],
      why: "No model could serve this turn. What you can do: pick another model.",
      errors: [],
      remedy: "What you can do: pick another model.",
    };
    const result = classifyRunErrorToSystemEntry("friendly lifecycle copy", {
      rawError,
      modelFailure,
    });
    expect(result.type).toBe("auth");
    expect(result.text).toContain("Reconnect Anthropic");
    expect(result.text).not.toContain("401");
    expect(result.data.rawError).toBe(rawError);
    expect(result.data.modelFailure).toEqual(modelFailure);
    expect(result.rollupKey).toBe("anthropic:auth");
  });
});

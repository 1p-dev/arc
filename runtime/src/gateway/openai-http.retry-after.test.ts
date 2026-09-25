import { describe, expect, it } from "vitest";
import { FailoverError } from "../agents/failover-error.js";
import { createModelFallbackFailureError } from "../agents/model-fallback-failure.js";
import { BackgroundUseRefusedError } from "../agents/model-picks.js";
import { classifyOpenAiHttpError } from "./openai-http.js";

function rateLimitFailure(retryAfterMs?: number) {
  return createModelFallbackFailureError({
    message: "All models failed (2)",
    attempts: [
      {
        provider: "anthropic",
        model: "claude-test",
        error: "usage limit reached",
        reason: "rate_limit",
      },
    ],
    retryAfterMs,
  });
}

describe("classifyOpenAiHttpError", () => {
  it("answers a job refused on an account whose terms rule out background use as 403, with its sentence", () => {
    const message =
      "This account's terms don't allow background use, so Fold has no model. Add a routing rule for Fold to choose one.";
    const classified = classifyOpenAiHttpError(new BackgroundUseRefusedError(message));
    expect(classified.status).toBe(403);
    expect(classified.body.error).toMatchObject({ message, code: "background_use_not_allowed" });
    expect(classified.retryAfterSeconds).toBeUndefined();
  });

  it("maps a terminal quota ceiling to 429 rate_limit_error", () => {
    const classified = classifyOpenAiHttpError(rateLimitFailure(60_000));

    expect(classified.status).toBe(429);
    expect(classified.body.error.type).toBe("rate_limit_error");
    expect(classified.body.error.code).toBe("rate_limit");
    // The real cause survives: a 500 would have prefixed "internal error".
    expect(classified.body.error.message).toContain("All models failed");
  });

  it("still reports an unclassified failure as 500", () => {
    const classified = classifyOpenAiHttpError(new Error("something broke"));

    expect(classified.status).toBe(500);
    expect(classified.body.error.type).toBe("api_error");
    expect(classified.retryAfterSeconds).toBeUndefined();
  });

  describe("Retry-After", () => {
    it.each([
      { label: "rounds up a part-second", ms: 1_400, expected: 2 },
      { label: "keeps a whole second", ms: 60_000, expected: 60 },
      { label: "floors sub-second waits at 1s", ms: 5, expected: 1 },
      { label: "caps a very long wait at 24h", ms: 9 * 24 * 60 * 60 * 1000, expected: 86_400 },
    ])("$label", ({ ms, expected }) => {
      expect(classifyOpenAiHttpError(rateLimitFailure(ms)).retryAfterSeconds).toBe(expected);
    });

    it.each([
      { label: "no window recorded", ms: undefined },
      { label: "an already-passed window", ms: 0 },
      { label: "a negative window", ms: -5_000 },
      { label: "a non-finite window", ms: Number.POSITIVE_INFINITY },
    ])("omits the header for $label", ({ ms }) => {
      expect(classifyOpenAiHttpError(rateLimitFailure(ms)).retryAfterSeconds).toBeUndefined();
    });

    it.each([
      { reason: "rate_limit" as const, status: 429, header: true },
      { reason: "billing" as const, status: 402, header: true },
      { reason: "overloaded" as const, status: 503, header: true },
      // A wait is meaningless on these: the request will not succeed later
      // without someone changing something, so the client must surface it now.
      { reason: "auth" as const, status: 401, header: false },
      { reason: "model_not_found" as const, status: 404, header: false },
    ])("$reason -> $status, header sent: $header", ({ reason, status, header }) => {
      const classified = classifyOpenAiHttpError(new FailoverError("nope", { reason, status, retryAfterMs: 30_000 }));

      expect(classified.status).toBe(status);
      expect(classified.retryAfterSeconds).toBe(header ? 30 : undefined);
    });
  });
});

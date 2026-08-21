import { describe, expect, it } from "vitest";
import { describeFailoverError } from "./failover-error.js";
import {
  createModelFallbackFailureError,
  serializeTerminalModelFailure,
  presentTerminalModelFailure,
} from "./model-fallback-failure.js";

describe("presentTerminalModelFailure", () => {
  it("turns an auth-only failure into provider reconnect guidance", () => {
    const result = presentTerminalModelFailure({
      attempts: [
        {
          provider: "anthropic",
          model: "claude-test",
          error: "401 invalid oauth token",
          reason: "auth",
        },
      ],
    });

    expect(result).toMatchObject({
      reason: "auth",
      provider: "anthropic",
      title: "Claude credentials rejected",
      action: { label: "Reconnect provider", path: "/admin/providers" },
    });
    expect(result.message).toContain("Reconnect this Claude account");
    expect(result.message).not.toContain("401");
  });

  it.each([
    {
      reason: "billing" as const,
      title: "Claude credits exhausted",
      actionPath: "/admin/providers",
    },
    {
      reason: "rate_limit" as const,
      title: "Claude usage limit reached",
      actionPath: "/admin/providers",
    },
    {
      reason: "model_not_found" as const,
      title: "No working model is configured",
      actionPath: "/admin/models",
    },
  ])("uses distinct $reason recovery copy", ({ reason, title, actionPath }) => {
    const result = presentTerminalModelFailure({
      attempts: [
        {
          provider: "anthropic",
          model: "claude-test",
          error: `raw ${reason} provider response`,
          reason,
        },
      ],
    });

    expect(result.title).toBe(title);
    expect(result.action.path).toBe(actionPath);
    expect(result.message).not.toContain(`raw ${reason}`);
  });

  it("reports exhausted context capacity instead of a missing model configuration", () => {
    const result = presentTerminalModelFailure({
      attempts: [
        {
          provider: "easy-dev-fake",
          model: "echo-128k",
          error: "Skipped: context window 128k can't hold this thread (~195k tokens)",
          reason: "context_too_small",
        },
      ],
      availableProviderIds: ["anthropic", "openai"],
    });

    expect(result).toMatchObject({
      reason: "context_too_small",
      provider: "easy-dev-fake",
      title: "Conversation does not fit the configured models",
      message: "Compact the conversation, or choose a model with a larger context window.",
      action: { label: "Choose a larger model", path: "/admin/models" },
    });
    expect(result.message).not.toContain("not in this agent's model chain");
    expect(result.message).not.toContain("No working model");
  });
});

// A terminal failure that carries no status is reported by every transport as
// 500 "api_error". An openai_compat client reads that as a retryable server
// blip and comes straight back -- which is how a rate-limited instance ended up
// serving a request every 1-2 seconds against a provider that had already said
// no for the week. The status has to describe the aggregated reason.
describe("createModelFallbackFailureError transport signalling", () => {
  const attempt = (reason: "rate_limit" | "billing" | "overloaded" | "auth", provider: string) => ({
    provider,
    model: `${provider}-model`,
    error: `raw ${reason}`,
    reason,
  });

  it.each([
    { reason: "rate_limit" as const, status: 429 },
    { reason: "billing" as const, status: 402 },
    { reason: "overloaded" as const, status: 503 },
    { reason: "auth" as const, status: 401 },
  ])("stamps $reason with HTTP $status", ({ reason, status }) => {
    const error = createModelFallbackFailureError({
      message: "all models failed",
      attempts: [attempt(reason, "anthropic")],
    });

    expect(error.status).toBe(status);
    expect(describeFailoverError(error).status).toBe(status);
  });

  it("derives the status from the aggregated reason, not the last attempt", () => {
    // Both attempts are limit-class but differ; the aggregate is `billing`
    // (402), not whichever candidate happened to fail last.
    const error = createModelFallbackFailureError({
      message: "all models failed",
      attempts: [attempt("billing", "openai"), attempt("rate_limit", "anthropic")],
    });

    expect(error.presentation.reason).toBe("billing");
    expect(error.status).toBe(402);
  });

  it("carries the retry window through to the transport", () => {
    const error = createModelFallbackFailureError({
      message: "all models failed",
      attempts: [attempt("rate_limit", "anthropic")],
      retryAfterMs: 90_000,
    });

    expect(error.retryAfterMs).toBe(90_000);
    expect(describeFailoverError(error).retryAfterMs).toBe(90_000);
  });

  it("leaves the retry window unset when no cooldown is known", () => {
    const error = createModelFallbackFailureError({
      message: "all models failed",
      attempts: [attempt("rate_limit", "anthropic")],
    });

    expect(error.retryAfterMs).toBeUndefined();
  });

  it("reports no status for a reason that maps to none", () => {
    // An unclassified failure must stay a 500: inventing a 4xx would tell the
    // client the request was at fault when we simply do not know.
    const error = createModelFallbackFailureError({
      message: "all models failed",
      attempts: [
        { provider: "anthropic", model: "claude-test", error: "who knows", reason: "unknown" },
      ],
    });

    expect(error.status).toBeUndefined();
  });
});

describe("the terminal card carries the explainer (operator, 2026-08-20)", () => {
  it("puts the walk on the presentation as trace rows and a composed why, with the no-fallback remedy first", () => {
    const result = presentTerminalModelFailure({
      fallbackConfigured: false,
      attempts: [
        {
          provider: "openai-codex",
          model: "gpt-5.6-terra",
          error: "OAuth token refresh failed",
          reason: "auth",
          dispatched: true,
        },
        {
          provider: "openai-codex",
          model: "gpt-5.5",
          error: "Provider openai-codex has auth issue",
          reason: "auth",
        },
      ],
    });
    expect(result.trace).toEqual([
      { ref: "openai-codex/gpt-5.6-terra", outcome: "failed", reason: "auth" },
      { ref: "openai-codex/gpt-5.5", outcome: "skipped", reason: "auth" },
    ]);
    expect(result.why).toBe(
      "No model could serve this turn. Why: openai-codex/gpt-5.6-terra: signed out on every usable account, needs reconnecting; openai-codex/gpt-5.5: signed out on every usable account, needs reconnecting. To: openai-codex/gpt-5.6-terra → openai-codex/gpt-5.5 (none served). No fallback is configured under Routes, so the chat stopped there. What you can do: add a fallback under Routes so the chat can continue on another model, or reconnect the account under Settings → Providers, or pick another model.",
    );
    // The existing guidance is untouched beside it.
    expect(result.reason).toBe("auth");
    expect(result.action.path).toBe("/admin/providers");
  });

  it("survives the error round-trip: the serialized presentation carries the same trace and why", () => {
    const error = createModelFallbackFailureError({
      message: "All models failed (1): xai/grok-4.6: rate limited (rate_limit)",
      attempts: [
        {
          provider: "xai",
          model: "grok-4.6",
          error: "rate limited",
          reason: "rate_limit",
          dispatched: true,
        },
      ],
      fallbackConfigured: true,
    });
    expect(serializeTerminalModelFailure(error)).toMatchObject({
      trace: [{ ref: "xai/grok-4.6", outcome: "failed", reason: "rate_limit" }],
      why: "No model could serve this turn. Why: xai/grok-4.6: rate-limited. To: xai/grok-4.6 (none served). What you can do: wait for it to recover, or pick another model.",
    });
  });
});

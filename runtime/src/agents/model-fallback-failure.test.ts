import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../canon/account-pools-unreadable.js";
import { REASON_POLICY, type FailoverReason } from "../canon/reason-policy.js";
import { EXTENSION_STATE_UNREADABLE_ERROR_CODE } from "./auth-profiles/extension-ready.js";
import { describeFailoverError } from "./failover-error.js";
import {
  UNCLASSIFIED_FAILURE_HEADLINE,
  createModelFallbackFailureError,
  formatTerminalModelFailureForUser,
  modelUsageLimitTurnText,
  noConnectedProviderFailure,
  resolveCooldownWaitResetAt,
  serializeTerminalModelFailure,
  presentTerminalModelFailure,
} from "./model-fallback-failure.js";
import { REMOVED_ROUTE_ACCOUNT_ERROR_CODE } from "./routing/removed-account-refusal.js";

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
      action: { label: "Reconnect provider", path: "/admin/accounts" },
    });
    expect(result.message).toContain("Reconnect this Claude account");
    expect(result.message).not.toContain("401");
  });

  it("says how to repair account pools that can't be read, and never to reconnect a provider", () => {
    const refused = {
      message: "All models failed",
      attempts: [
        {
          provider: "anthropic",
          model: "claude-test",
          error: ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL,
          reason: "auth" as const,
        },
      ],
    };
    const failure = createModelFallbackFailureError(refused);
    const outsiders = createModelFallbackFailureError({ ...refused, poolHint: { outside: true } });
    expect(formatTerminalModelFailureForUser(outsiders)).not.toContain("Account pools and save");

    const text = formatTerminalModelFailureForUser(failure);
    expect(text).toContain("The account pools can't be read");
    expect(text).toContain("choose its pools again under Account pools and save");
    const { title, message, action, why, remedy, errors } = failure.presentation;
    expect(JSON.stringify({ title, message, action, why, remedy, errors })).not.toMatch(/reconnect/i);
  });

  it.each([
    {
      reason: "billing" as const,
      title: "Claude credits exhausted",
      actionPath: "/admin/accounts",
    },
    {
      reason: "rate_limit" as const,
      title: "Claude usage limit reached",
      actionPath: "/admin/accounts",
    },
    {
      reason: "model_not_found" as const,
      title: "The configured model is not available",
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

  // #529 (tenant-1a2b3c4e, v0.3.167): the provider rejected the REQUEST -- a
  // tool_result with no matching tool_use -- and the card told the operator to
  // fix a model chain that was never broken. They added an account and
  // refreshed auth chasing it. A malformed conversation is not a configuration
  // fault and no chain edit or rotation can fix it.
  it("names the account the turn named when its sign-in no longer works", () => {
    const attempt = {
      provider: "openai-codex",
      model: "gpt-test",
      error: "OAuth session for openai-codex can no longer be refreshed. Reconnect this provider account.",
      reason: "auth_permanent" as const,
    };
    const named = presentTerminalModelFailure({
      attempts: [{ ...attempt, namedAccount: "ChatGPT subscription (Work)" }],
    });
    expect(named.title).toBe("ChatGPT sign-in expired");
    expect(named.message).toContain("Reconnect ChatGPT subscription (Work) under Admin → Accounts & Pools.");
    expect(presentTerminalModelFailure({ attempts: [attempt] }).message).toContain("Reconnect this ChatGPT account");
  });

  describe("when the account picked for the turn is out for good", () => {
    const limited = {
      provider: "openai",
      model: "gpt-test",
      // A genuine ceiling (carries "exceeded"): a bare "rate limited" presents as overloaded.
      error: "429 rate limit exceeded",
      reason: "rate_limit" as const,
      dispatched: true as const,
    };
    const picked = {
      provider: "google-antigravity",
      model: "gemini-test",
      error: "Provider google-antigravity has suspended issue (skipping all models)",
      reason: "suspended" as const,
      namedAccount: "Google Antigravity (Work)",
    };
    const present = (attempts: Parameters<typeof presentTerminalModelFailure>[0]["attempts"], modelPicked = true) =>
      presentTerminalModelFailure({
        attempts,
        modelPicked,
        requestedRef: "google-antigravity/gemini-test",
        availableProviderIds: ["openrouter"],
      });

    it("says a suspended pick first, what else failed, and how to go on without it", () => {
      const card = present([picked, limited]);
      expect(card.title).toBe("The picked account is suspended");
      expect(card.message).toContain("Google Antigravity suspended the picked account, Google Antigravity (Work)");
      expect(card.message).toContain("can appeal with Google Antigravity");
      expect(card.message).toContain("No other model answered: openai/gpt-test: rate-limited");
      expect(card.message).toContain(
        "To go on without this account, pick another model for this chat, or choose Your routing in the model picker.",
      );
      expect(card.action).toEqual({ label: "Review accounts", path: "/admin/accounts" });
      for (const text of [card.message, card.why, card.remedy]) {
        expect(text).not.toMatch(/model chain|OpenRouter|per use|other accounts/);
      }
      expect(card.availableProviders).toEqual([]);
      // What the transport and the walk act on is as before.
      const unnamed = present([{ ...picked, namedAccount: undefined }, limited]);
      expect(card.reason).toBe(unnamed.reason);
      expect(card.attempts).toHaveLength(2);
    });

    it("doesn't send a chat with only its account picked to Your routing, which it follows already", () => {
      const card = present([picked, limited], false);
      expect(card.message).toContain("To go on without this account, pick another model for this chat.");
      expect(`${card.message} ${card.remedy}`).not.toContain("Your routing");
    });

    it("keeps the card of a removed account in the routing, which is what ended the turn", () => {
      const removed = {
        provider: "openai",
        model: "gpt-test",
        error: "Your routing chose OpenAI (Old) for this turn, and it was removed on 2026-12-20.",
        reason: "no_usable_account" as const,
        code: REMOVED_ROUTE_ACCOUNT_ERROR_CODE,
      };
      for (const reason of ["suspended", "auth_permanent"] as const) {
        const card = present([{ ...picked, reason }, removed]);
        expect(card.title).toBe("The account in your routing was removed");
        expect(card.message).toBe(removed.error);
      }
    });

    it("gives the provider's own appeal page when it sent one", () => {
      const error =
        '403: {"error":{"details":[{"reason":"TOS_VIOLATION","metadata":{"appeal_url":"https://antigravity.google.com/appeal"}}]}}';
      expect(present([{ ...picked, error }]).message).toContain("can appeal at https://antigravity.google.com/appeal.");
    });

    it("points a scheduled job at its own setting, and keeps a router's refused key in view", () => {
      const card = presentTerminalModelFailure({
        attempts: [picked, { ...limited, keyRejectedBy: ["CLIProxyAPI"] }],
        requestedRef: "google-antigravity/gemini-test",
        unattended: true,
      });
      expect(card.title).toBe("The picked account is suspended");
      expect(card.message).toContain("CLIProxyAPI rejected Arc's key");
      expect(card.message).toContain("change the model or account set for this chat or job");
      expect(card.message).not.toContain("Your routing");
    });

    it("says a pick refused for good needs reconnecting, when other models failed for other reasons", () => {
      const card = present([{ ...picked, reason: "auth_permanent" }, limited]);
      expect(card.title).toBe("The picked account needs reconnecting");
      expect(card.message).toContain("Reconnect Google Antigravity (Work) under Admin → Accounts & Pools.");
      expect(card.message).not.toMatch(/model chain|OpenRouter/);
    });

    it("leaves the card as it was for a fallback's account, and for one nobody picked", () => {
      expect(present([limited, picked]).title).not.toContain("picked account");
      expect(present([{ ...picked, namedAccount: undefined }, limited]).title).not.toContain("picked account");
    });
  });

  it("names a rejected conversation instead of blaming the model chain", () => {
    const result = presentTerminalModelFailure({
      attempts: [
        {
          provider: "anthropic",
          model: "claude-opus-5",
          error: "LLM request rejected: messages.68.content.5: unexpected tool_use_id found in tool_result blocks",
          reason: "format",
        },
      ],
      availableProviderIds: ["groq"],
    });

    expect(result.reason).toBe("format");
    expect(result.title).not.toBe("No working model is configured");
    // The remedy must not send anyone to the chain, the providers page, or a
    // reconnect -- none of those touch a malformed turn.
    expect(result.message).not.toContain("fallback chain");
    expect(result.message).not.toContain("Reconnect");
    // And it must not advertise an unrelated connected provider (#542's hint).
    expect(result.message).not.toContain("groq");
  });

  // The same aggregation gap on the reason I added in e41387340: every account
  // unusable is a KNOWN state, and it was arriving at the card as "unknown".
  it("keeps a no-usable-account failure out of the configuration card", () => {
    const result = presentTerminalModelFailure({
      attempts: [
        {
          provider: "moonshot",
          model: "kimi-k3",
          error: "No available auth profile for moonshot (all in cooldown or unavailable).",
          reason: "no_usable_account",
        },
      ],
    });

    expect(result.reason).toBe("no_usable_account");
    expect(result.title).not.toBe("No working model is configured");
    expect(result.message).not.toContain("fallback chain");
  });

  // A turn that timed out everywhere is not a configuration fault either.
  it("keeps an all-timeouts failure out of the configuration card", () => {
    const result = presentTerminalModelFailure({
      attempts: [
        { provider: "anthropic", model: "claude-opus-5", error: "timed out", reason: "timeout" },
        { provider: "openai", model: "gpt-5.5", error: "timed out", reason: "timeout" },
      ],
    });

    expect(result.reason).toBe("timeout");
    expect(result.title).not.toBe("No working model is configured");
  });

  // THE PARITY GUARD ({90d}, 2026-08-22): once a unanimous reason survives
  // aggregation, any canon reason WITHOUT a presenter arm renders through the
  // default -- which is the defect being fixed, one level along. A new reason
  // must not be able to fall through to the configuration card unnoticed, the
  // way `no_usable_account` did after e41387340 added it.
  it("gives every canon reason a presenter arm, so none falls through to the configuration card", () => {
    const reasons = Object.keys(REASON_POLICY) as FailoverReason[];
    // `unknown` IS the default: a genuinely unclassified failure is the one
    // case the configuration card legitimately answers.
    const classified = reasons.filter((reason) => reason !== "unknown");
    expect(classified.length).toBeGreaterThan(5);
    for (const reason of classified) {
      const result = presentTerminalModelFailure({
        attempts: [{ provider: "anthropic", model: "claude-opus-5", error: "boom", reason }],
      });
      expect(result.title, `${reason} falls through to the default card`).not.toBe("No working model is configured");
    }
  });

  // #542: the card the customer actually read named a provider they had never
  // heard of, because the default branch appends the availableProviders hint.
  it("says the instance is restarting, and names no provider at all", () => {
    const result = presentTerminalModelFailure({
      attempts: [
        {
          provider: "anthropic",
          model: "claude-opus-5",
          error: "Gateway is draining for restart; new tasks are not accepted",
          reason: "gateway_restarting",
        },
      ],
      // The exact shape that produced "groq is connected but is not in this
      // agent's model chain": a connected provider outside the chain.
      availableProviderIds: ["groq"],
    });

    expect(result.reason).toBe("gateway_restarting");
    // No cause recorded: neither promise nor deny a return.
    expect(result.title).toBe("Arc can't take new messages right now");
    expect(result.message).not.toContain("groq");
    expect(result.message).not.toContain("fallback chain");
    expect(result.message).not.toContain("No working model");
    expect(result.provider).toBeUndefined();
  });

  // The title names the cause (#546). The last sentence follows one fact only, for every cause alike: a held message
  // sent again would be done twice, and one nobody holds is never answered.
  const drainTitles = [
    { drainCause: "restart" as const, title: "Arc is restarting", lead: "It can't take new messages right now. " },
    { drainCause: "stop" as const, title: "Arc is stopping", lead: "It can't take new messages right now. " },
    { drainCause: undefined, title: "Arc can't take new messages right now", lead: "" },
  ];
  const whatToDo = [
    { messageHeld: true, closing: "Your message is kept. Arc will answer it when it is running again." },
    { messageHeld: false, closing: "Send it again when Arc is running." },
    { messageHeld: undefined, closing: "If no answer comes once Arc is running again, send it again." },
  ];
  it.each(drainTitles.flatMap((cause) => whatToDo.map((held) => ({ ...cause, ...held }))))(
    "says what to do with the message: cause $drainCause, held $messageHeld",
    ({ drainCause, title, lead, messageHeld, closing }) => {
      const result = presentTerminalModelFailure({
        attempts: [
          {
            provider: "anthropic",
            model: "claude-opus-5",
            error: "Gateway is draining for restart; new tasks are not accepted",
            reason: "gateway_restarting",
            ...(drainCause ? { drainCause } : {}),
            ...(messageHeld !== undefined ? { messageHeld } : {}),
          },
        ],
        availableProviderIds: ["groq"],
      });

      expect(result.title).toBe(title);
      expect(result.message).toBe(`${lead}Nothing is wrong with the model or the account. ${closing}`);
    },
  );

  // A refused walk whose earlier models were skipped or failed: the refusal is what ended the turn, whatever they said.
  const refused = {
    provider: "openai",
    model: "gpt-test",
    error: "Gateway is draining for restart; new tasks are not accepted",
    reason: "gateway_restarting" as const,
    drainCause: "restart" as const,
  };
  const resting = {
    provider: "anthropic",
    model: "claude-opus-5",
    error: "Provider anthropic is in cooldown",
    reason: "rate_limit" as const,
  };
  it.each([
    { before: "a resting account", first: resting },
    { before: "a router that rejected Arc's key", first: { ...resting, keyRejectedBy: ["CLIProxyAPI"] } },
    {
      before: "a picked account that is suspended",
      first: { ...resting, reason: "suspended" as const, namedAccount: "Anthropic (Work)" },
    },
    {
      before: "a picked account that needs reconnecting",
      first: { ...resting, reason: "auth_permanent" as const, namedAccount: "Anthropic (Work)" },
    },
    {
      before: "extensions that can't be read",
      first: { ...resting, reason: "unknown" as const, code: EXTENSION_STATE_UNREADABLE_ERROR_CODE },
    },
  ])("names the restart, and nothing about the provider, after $before", ({ first }) => {
    const { presentation, reason } = createModelFallbackFailureError({
      message: "All models failed (2)",
      attempts: [first, { ...refused, nothingRan: true, messageHeld: true }],
      requestedRef: "anthropic/claude-opus-5",
      ruleId: "work-chats",
      modelPicked: true,
    });

    expect(reason).toBe("gateway_restarting");
    expect(presentation).toMatchObject({
      title: "Arc is restarting",
      message:
        // Not "Nothing is wrong with the model or the account": the first one may need attention.
        "It can't take new messages right now. Your message is kept. Arc will answer it when it is running again.",
      action: { path: "/" },
    });
  });

  it("neither promises an answer nor asks for the message again once a model had started", () => {
    // Even if a caller called the message held: with work begun, that is not true.
    const result = presentTerminalModelFailure({
      attempts: [
        { ...resting, dispatched: true },
        { ...refused, nothingRan: false, messageHeld: true },
      ],
    });

    expect(result.title).toBe("Arc is restarting");
    expect(result.message).toBe(
      "It can't take new messages right now. " +
        "This turn stopped before it finished. Check what's already done before you try again.",
    );
  });

  it("reports exhausted context capacity instead of a missing model configuration", () => {
    const result = presentTerminalModelFailure({
      attempts: [
        {
          provider: "player-one-dev-fake",
          model: "echo-128k",
          error: "Skipped: context window 128k can't hold this thread (~195k tokens)",
          reason: "context_too_small",
        },
      ],
      availableProviderIds: ["anthropic", "openai"],
    });

    expect(result).toMatchObject({
      reason: "context_too_small",
      provider: "player-one-dev-fake",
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
      attempts: [{ provider: "anthropic", model: "claude-test", error: "who knows", reason: "unknown" }],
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
      "No model could serve this turn. Why: openai-codex/gpt-5.6-terra: signed out on every usable account, needs reconnecting; openai-codex/gpt-5.5: signed out on every usable account, needs reconnecting. To: openai-codex/gpt-5.6-terra → openai-codex/gpt-5.5 (none served). No fallback is configured under Routes, so the chat stopped there. What you can do: add a fallback under Routes so the chat can continue on another model, or reconnect the account under Admin → Accounts & Pools, or pick another model.",
    );
    // The existing guidance is untouched beside it.
    expect(result.reason).toBe("auth");
    expect(result.action.path).toBe("/admin/accounts");
  });

  it("survives the error round-trip: the serialized presentation carries the same trace and why", () => {
    const error = createModelFallbackFailureError({
      message: "All models failed (1): xai/grok-4.6: rate limited (rate_limit)",
      attempts: [
        {
          provider: "xai",
          model: "grok-4.6",
          // A genuine ceiling (carries "exceeded"); a bare "rate limited" is
          // the transient provider throttle and presents as overloaded.
          error: "429 rate limit exceeded",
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

describe("the limit card says when the limit lifts", () => {
  const NOW = Date.parse("2026-11-14T09:10:00.000Z");
  const limited = (until?: number, provider = "openai-codex") => ({
    provider,
    model: "gpt-6-sol",
    error: "429 usage limit exceeded",
    reason: "rate_limit" as const,
    ...(until === undefined ? {} : { until }),
  });

  it("names the soonest reset as a clock, which stays true when the entry is read hours later", () => {
    const result = presentTerminalModelFailure({
      attempts: [limited(NOW + 50 * 60_000), limited(NOW + 3 * 3_600_000)],
      now: NOW,
    });

    expect(result.reason).toBe("rate_limit");
    expect(result.message).toContain("to reset at 10:00 UTC, or switch to another connected provider.");
    expect(result.message).not.toMatch(/minutes|hours/);
  });

  it("dates a reset that is not today", () => {
    const result = presentTerminalModelFailure({ attempts: [limited(NOW + 26 * 3_600_000)], now: NOW });
    expect(result.message).toContain("to reset on 2026-11-15 at 11:10 UTC, or");
  });

  it("with several providers, says the time is the first one's", () => {
    const result = presentTerminalModelFailure({
      attempts: [limited(NOW + 50 * 60_000), limited(NOW + 3 * 3_600_000, "anthropic")],
      now: NOW,
    });
    expect(result.message).toContain("to reset (the first at 10:00 UTC), or switch");
  });

  it("says nothing of a time it does not know, one already past, or one that is not a date", () => {
    for (const attempts of [
      [limited()],
      [limited(NOW - 60_000)],
      [limited(Number.POSITIVE_INFINITY)],
      [limited(9e15)],
    ]) {
      const result = presentTerminalModelFailure({ attempts, now: NOW });
      expect(result.message).toMatch(/to reset, or switch to another connected provider\./);
      expect(result.message).not.toContain("UTC");
    }
  });
});

describe("the first turn's words for a model's own usage limit are the card's", () => {
  const NOW = Date.parse("2026-12-09T14:00:00.000Z");
  const RESET = Date.parse("2026-12-09T16:06:00.000Z");

  it("says the same title and sentence the terminal card gives from the next turn on", () => {
    const card = presentTerminalModelFailure({
      attempts: [
        {
          provider: "cliproxy",
          model: "gpt-6.2-astra",
          error: "429 usage_limit_reached",
          reason: "rate_limit",
          until: RESET,
          limitScope: "model",
        },
      ],
      now: NOW,
    });
    const text = modelUsageLimitTurnText({ provider: "cliproxy", model: "gpt-6.2-astra", resetAtMs: RESET, now: NOW });

    expect(card.title).toBe("Usage limit reached for cliproxy/gpt-6.2-astra");
    expect(text).toBe(`⚠️ ${card.title}. ${card.message}`);
    expect(text).toContain("resets at 16:06 UTC");
  });

  it("dates a reset that is not today, and gives no words for a reset no clock can show", () => {
    expect(
      modelUsageLimitTurnText({ provider: "cliproxy", model: "m", resetAtMs: NOW + 26 * 3_600_000, now: NOW }),
    ).toContain("resets on 2026-12-10 at 16:00 UTC");
    for (const resetAtMs of [NOW - 1, Number.POSITIVE_INFINITY, Number.NaN, 9e15]) {
      expect(modelUsageLimitTurnText({ provider: "cliproxy", model: "m", resetAtMs, now: NOW })).toBeUndefined();
    }
  });
});

describe("a transient provider throttle never presents as the customer's usage limit", () => {
  // Tenant 92a3b4c6, 2026-08-24: a Claude Max customer at a fraction of their
  // window was told "Claude usage limit reached" five times in one chat. The
  // upstream body each time was Anthropic's bare OAuth throttle below: a
  // rate_limit_error with details:null and no retry-after or throughput figure.
  // classifyFailoverReason resolves it to rate_limit (the broad pattern wins),
  // and the cooldown gate already corrects that with the canonical detector;
  // the terminal card must apply the same correction.
  const BARE_THROTTLE =
    '{"type":"error","error":{"details":null,"type":"rate_limit_error","message":"Rate limited"},"request_id":"req_011CeMSv6dwgUf2HdWNiNttE"}';
  const throttledAttempt = {
    provider: "anthropic",
    model: "claude-test",
    error: BARE_THROTTLE,
    reason: "rate_limit" as const,
    dispatched: true as const,
  };

  it("presents the bare throttle as the provider being busy, not a usage limit", () => {
    const result = presentTerminalModelFailure({
      attempts: [throttledAttempt],
      availableProviderIds: ["groq"],
    });

    expect(result.reason).toBe("overloaded");
    expect(result.title).toBe("Claude is busy");
    expect(`${result.title} ${result.message}`).not.toMatch(/usage limit|to reset/i);
    expect(result.trace).toMatchObject([{ ref: "anthropic/claude-test", outcome: "failed", reason: "overloaded" }]);
  });

  it("signals the transport with the overload status, not a ceiling to wait out", () => {
    const error = createModelFallbackFailureError({
      message: "All models failed (1): anthropic/claude-test: Rate limited (rate_limit)",
      attempts: [throttledAttempt],
    });

    expect(describeFailoverError(error)).toMatchObject({ reason: "overloaded", status: 503 });
  });

  it("keeps a genuine ceiling as the usage limit", () => {
    const result = presentTerminalModelFailure({
      attempts: [
        {
          ...throttledAttempt,
          error:
            '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."},"request_id":"req_x"}',
        },
      ],
    });

    expect(result.reason).toBe("rate_limit");
    expect(result.title).toBe("Claude usage limit reached");
  });

  it("keeps a cooldown skip as the usage limit even though its wording carries no specifics", () => {
    // A skip never spoke to the provider: its error is our own sentence, which
    // the detector would otherwise read as a bare throttle.
    const result = presentTerminalModelFailure({
      attempts: [
        {
          provider: "anthropic",
          model: "claude-test",
          error: "Provider anthropic has rate_limit issue (skipping all models)",
          reason: "rate_limit",
        },
      ],
    });

    expect(result.reason).toBe("rate_limit");
    expect(result.title).toBe("Claude usage limit reached");
  });
});

describe("unclassified provider failures read as a consumer sentence", () => {
  // 2026-08-23: an unreadable OpenAI WebSocket error frame classified as
  // `unknown`, and the card told the customer their models were misconfigured
  // when they were not. Operator ruling 2026-08-25: benching on `unknown`
  // stays; the SURFACED notice must be a consumer sentence, never the raw word.
  const unknownAttempt = {
    provider: "openai",
    model: "gpt-5.6-luna",
    error: "OpenAI WebSocket error frame carried no error detail",
    reason: "unknown" as const,
    dispatched: true as const,
  };

  it("never surfaces the raw reason word to the customer", () => {
    const error = createModelFallbackFailureError({
      message: "All models failed (1)",
      attempts: [unknownAttempt],
    });
    const card = formatTerminalModelFailureForUser(error);
    expect(card).not.toMatch(/\bunknown\b/i);
    // The structured reason is still carried for routing/telemetry.
    expect(error.presentation.reason).toBe("unknown");
  });

  it("names the provider, says what happened, and gives one next step", () => {
    const error = createModelFallbackFailureError({
      message: "All models failed (1)",
      attempts: [unknownAttempt],
    });
    const card = formatTerminalModelFailureForUser(error);
    expect(card).toContain("error we could not read");
    expect(card).toMatch(/openai/i);
    expect(card).toContain("paused briefly");
    expect(card).toContain("Admin → Routing & Models");
  });

  it("does NOT tell the customer their models are misconfigured", () => {
    // The inversion: the old copy blamed configuration for a provider fault.
    const error = createModelFallbackFailureError({
      message: "All models failed (1)",
      attempts: [unknownAttempt],
    });
    expect(formatTerminalModelFailureForUser(error)).not.toContain("No working model is configured");
  });

  it("still blames configuration when the models really are unusable", () => {
    // Inversion the other way: a model_not_found chain must keep its own arm,
    // so the new copy cannot have swallowed the configuration case.
    const error = createModelFallbackFailureError({
      message: "All models failed (1)",
      attempts: [{ ...unknownAttempt, reason: "model_not_found" as const }],
    });
    const card = formatTerminalModelFailureForUser(error);
    expect(card).not.toContain("error we could not read");
  });
});

describe("UI parity for the unclassified-failure headline", () => {
  // The UI cannot import this constant across the project boundary, so it keeps
  // a copy for the case where a summary arrives with no structured
  // modelFailure. Canon rule: one owner, plus a test that fails when the copy
  // drifts. Both sides moved together on 2026-08-25; nothing enforced it before.
  const CARDS_TSX = fileURLToPath(new URL("../../../ui/src/components/assistant-ui/thread/cards.tsx", import.meta.url));

  it("finds the gateway's sentence verbatim in the UI card", () => {
    const source = readFileSync(CARDS_TSX, "utf8");
    // Prove the instrument can fail: the file must be the one we think it is.
    expect(source).toContain("modelFailure?.title");
    expect(source).toContain(UNCLASSIFIED_FAILURE_HEADLINE);
  });
});

describe("noConnectedProviderFailure", () => {
  it("is the auth arm in its own words, with no attempt and no provider named", () => {
    // A home with no cloud credentials, so the host running the test can't add the hint.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "no-provider-plain-"));
    const failure = noConnectedProviderFailure({ HOME: home });

    expect(failure.attempts).toEqual([]);
    expect(failure.presentation.reason).toBe("auth");
    expect(failure.presentation.provider).toBeUndefined();
    // An install that never had an account has nothing to reconnect.
    expect(failure.presentation.title).toBe("No model provider is connected");
    expect(failure.presentation.message).toBe("Connect a model provider on the Accounts page.");
    expect(failure.presentation.action).toEqual({ label: "Open Accounts", path: "/admin/accounts" });
    expect(formatTerminalModelFailureForUser(failure)).toBe(
      "⚠️ No model provider is connected. Connect a model provider on the Accounts page.",
    );
    expect(formatTerminalModelFailureForUser(failure)).not.toMatch(/reconnect/i);
  });

  it("names the account to add when the host holds AWS or Google credentials, which routing does not count", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "no-provider-hint-"));
    const none = noConnectedProviderFailure({ HOME: home });
    expect(none.message).toBe("No model to run on: no model provider is connected");

    const aws = noConnectedProviderFailure({ HOME: home, AWS_PROFILE: "work" });
    expect(aws.message).toBe(
      "No model to run on: no model provider is connected. Add Amazon Bedrock as an account on the Accounts page.",
    );
    expect(formatTerminalModelFailureForUser(aws)).toBe(
      "⚠️ No model provider is connected. Add Amazon Bedrock as an account on the Accounts page.",
    );
    expect(aws.presentation.action).toEqual({ label: "Open Accounts", path: "/admin/accounts" });
    expect(aws.attempts).toEqual([]);

    // The default credential files count by existing alone; their contents are never read.
    fs.mkdirSync(path.join(home, ".config", "gcloud"), { recursive: true });
    fs.writeFileSync(path.join(home, ".config", "gcloud", "application_default_credentials.json"), "not json");
    expect(noConnectedProviderFailure({ HOME: home }).presentation.message).toBe(
      "Add Google Vertex as an account on the Accounts page.",
    );
    fs.mkdirSync(path.join(home, ".aws"));
    fs.writeFileSync(path.join(home, ".aws", "credentials"), "");
    expect(noConnectedProviderFailure({ HOME: home }).presentation.message).toBe(
      "Add Amazon Bedrock or Google Vertex as an account on the Accounts page.",
    );
  });

  it("ignores an explicit reason when there are attempts to derive one from", () => {
    const presentation = presentTerminalModelFailure({
      attempts: [{ provider: "p", model: "m", error: "slow", reason: "timeout" }],
      reason: "auth",
    });
    expect(presentation.reason).toBe("timeout");
  });
});

describe("cooldown wait reset and rate-limit-burst classification", () => {
  const NOW = Date.parse("2026-12-20T21:00:00.000Z");
  const RESET_AT = Date.parse("2026-12-20T21:58:00.000Z");

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps a dispatched rate-limit-burst cooldown attempt as rate_limit and resolves its wait reset time", () => {
    const error = createModelFallbackFailureError({
      message: "All models failed (2)",
      attempts: [
        {
          provider: "openai",
          model: "gpt-6-luna",
          reason: "rate_limit",
          until: RESET_AT,
          error:
            "Provider openai is in cooldown: Your OpenAI account (Fake Cooled OpenAI) hit its rate limit; it is usable again in about an hour (21:58 UTC).",
        },
        {
          provider: "openai",
          model: "gpt-6-sol",
          reason: "rate_limit",
          dispatched: true,
          cooldownReason: "rate-limit-burst",
          until: RESET_AT,
          error:
            "Your OpenAI account (Fake Cooled OpenAI) hit its rate limit; it is usable again in about an hour (21:58 UTC).",
        },
      ],
    });

    expect(error.presentation.reason).toBe("rate_limit");
    expect(error.presentation.resetAt).toBe(RESET_AT);
    expect(resolveCooldownWaitResetAt(error, NOW)).toBe(RESET_AT);
  });

  it("still treats a genuine transient provider throttle without a recorded cooldown reason as overloaded", () => {
    const error = createModelFallbackFailureError({
      message: "All models failed (1)",
      attempts: [
        {
          provider: "anthropic",
          model: "claude-fable-5-2",
          reason: "rate_limit",
          dispatched: true,
          error: "Rate limited",
        },
      ],
    });

    expect(error.presentation.reason).toBe("overloaded");
    expect(resolveCooldownWaitResetAt(error, NOW)).toBeUndefined();
  });
});

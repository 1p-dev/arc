import { describe, expect, it } from "vitest";
import { PLAYER_ONE_PLAN_USED_UP_CODE, PLAYER_ONE_PLAN_USED_UP_TITLE } from "../canon/player-one-plans.js";
import { describeFailoverError, FailoverError } from "./failover-error.js";
import {
  createModelFallbackFailureError,
  formatTerminalModelFailureForUser,
  serializeTerminalModelFailure,
} from "./model-fallback-failure.js";
import { PLAYER_ONE_PLAN_BUY_FALLBACK_PATH, PlayerOnePlanUsedUpError } from "./player-one-plan-used-up.js";

// The used-up card of a Player One AI plan (A3, plan section 5): the walk's terminal card, with Connect your own AI and
// Buy a plan, the plan's buy page when it has one, else Arc's Accounts page.

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

const attempt = {
  provider: "player-one-provider",
  model: "claude-haiku-5-5",
  error: `${PLAYER_ONE_PLAN_USED_UP_TITLE}.`,
  reason: "rate_limit" as const,
  status: 429,
  code: PLAYER_ONE_PLAN_USED_UP_CODE,
  dispatched: true as const,
};

describe("the Player One AI used-up card", () => {
  it("is a rate-limit failover with its code, its status and the wait until the reset", () => {
    const error = new PlayerOnePlanUsedUpError({ model: "claude-haiku-5-5", until: NOW + 60_000, now: NOW });
    expect(error).toBeInstanceOf(FailoverError);
    expect(describeFailoverError(error)).toMatchObject({
      reason: "rate_limit",
      status: 429,
      code: PLAYER_ONE_PLAN_USED_UP_CODE,
      retryAfterMs: 60_000,
    });
  });

  it("ends the walk with the used-up words, Connect your own AI and the plan's buy page", () => {
    const failure = createModelFallbackFailureError({
      message: "all models failed",
      attempts: [attempt],
      lastError: new PlayerOnePlanUsedUpError({ now: NOW, buyUrl: "https://1p.dev/plans/buy" }),
    });
    const card = serializeTerminalModelFailure(failure);
    expect(card).toMatchObject({
      reason: "rate_limit",
      title: PLAYER_ONE_PLAN_USED_UP_TITLE,
      action: { label: "Connect your own AI", path: "/admin/accounts" },
      links: [{ label: "Buy a plan", href: "https://1p.dev/plans/buy" }],
    });
    expect(formatTerminalModelFailureForUser(failure)).toContain(PLAYER_ONE_PLAN_USED_UP_TITLE);
  });

  it("sends Buy a plan to Arc's Accounts page when the plan names no buy page", () => {
    const failure = createModelFallbackFailureError({
      message: "all models failed",
      attempts: [attempt],
      lastError: new PlayerOnePlanUsedUpError({ now: NOW }),
    });
    expect(failure.presentation.links).toEqual([{ label: "Buy a plan", href: PLAYER_ONE_PLAN_BUY_FALLBACK_PATH }]);
  });

  // Mai, 7 Dec 16:35 (via the Arc lead): a paid plan's card names the plan, not the hidden "Player One AI" (a paid plan
  // shows real model names, T-1207 two extensions); the free trial keeps its words.
  it("words the card by tier: the paid plan's allowance, or the free trial's Player One AI", () => {
    expect(new PlayerOnePlanUsedUpError({ now: NOW, tier: "paid" }).message).toBe(
      "Your Player One plan allowance is used up.",
    );
    expect(new PlayerOnePlanUsedUpError({ now: NOW, tier: "free-trial" }).message).toBe(
      "Your free Player One AI is used up.",
    );
    expect(new PlayerOnePlanUsedUpError({ now: NOW }).message).toBe("Your free Player One AI is used up.");
  });

  it("uses paid-plan wording and Upgrade your plan when a paid plan has a buyUrl", () => {
    const paidError = new PlayerOnePlanUsedUpError({
      now: NOW,
      buyUrl: "https://1p.dev/plans/upgrade",
      tier: "paid",
    });
    expect(paidError.message).toBe("Your Player One plan allowance is used up.");
    expect(paidError.tier).toBe("paid");
    const failure = createModelFallbackFailureError({
      message: "all models failed",
      attempts: [{ ...attempt, error: paidError.message }],
      lastError: paidError,
    });
    const card = serializeTerminalModelFailure(failure);
    expect(card).toMatchObject({
      reason: "rate_limit",
      title: "Your Player One plan allowance is used up",
      message: "Connect your own AI to carry on now, or upgrade your plan.",
      action: { label: "Connect your own AI", path: "/admin/accounts" },
      links: [{ label: "Upgrade your plan", href: "https://1p.dev/plans/upgrade" }],
    });
    const userText = formatTerminalModelFailureForUser(failure);
    expect(userText).toContain("Your Player One plan allowance is used up");
    expect(userText.toLowerCase()).not.toContain("free");
  });

  it("uses paid-plan wording with Buy a plan and the standard subtitle when a paid plan has no buyUrl", () => {
    const paidError = new PlayerOnePlanUsedUpError({ now: NOW, tier: "paid" });
    const failure = createModelFallbackFailureError({
      message: "all models failed",
      attempts: [{ ...attempt, error: paidError.message }],
      lastError: paidError,
    });
    const card = serializeTerminalModelFailure(failure);
    expect(card).toMatchObject({
      reason: "rate_limit",
      title: "Your Player One plan allowance is used up",
      message: "Connect your own AI to carry on now, or buy a plan.",
      action: { label: "Connect your own AI", path: "/admin/accounts" },
      links: [{ label: "Buy a plan", href: PLAYER_ONE_PLAN_BUY_FALLBACK_PATH }],
    });
  });

  it("keeps free-trial wording for free-trial, absent, or unknown tier values and never leaks unknown values", () => {
    for (const tier of ["free-trial", undefined, "enterprise" as unknown as "paid"] as const) {
      const err = new PlayerOnePlanUsedUpError({
        now: NOW,
        buyUrl: "https://1p.dev/plans/buy",
        ...(tier !== undefined ? { tier } : {}),
      });
      expect(err.message).toBe(`${PLAYER_ONE_PLAN_USED_UP_TITLE}.`);
      if (tier === "free-trial") {
        expect(err.tier).toBe("free-trial");
      } else {
        expect(err.tier).toBeUndefined();
      }
      const failure = createModelFallbackFailureError({
        message: "all models failed",
        attempts: [attempt],
        lastError: err,
      });
      const card = serializeTerminalModelFailure(failure);
      expect(card).toMatchObject({
        title: PLAYER_ONE_PLAN_USED_UP_TITLE,
        message: "Connect your own AI to carry on now, or buy a plan.",
        action: { label: "Connect your own AI", path: "/admin/accounts" },
        links: [{ label: "Buy a plan", href: "https://1p.dev/plans/buy" }],
      });
      expect(JSON.stringify(card)).not.toContain("enterprise");
    }
  });

  it("leaves every other terminal card as it was, with no links", () => {
    const failure = createModelFallbackFailureError({
      message: "all models failed",
      attempts: [{ ...attempt, provider: "anthropic", code: undefined }],
      lastError: new FailoverError("rate limited", { reason: "rate_limit", provider: "anthropic" }),
    });
    expect(failure.presentation.title).not.toBe(PLAYER_ONE_PLAN_USED_UP_TITLE);
    expect(failure.presentation).not.toHaveProperty("links");
  });
});

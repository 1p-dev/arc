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

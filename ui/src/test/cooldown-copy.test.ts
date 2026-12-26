import { describe, expect, it } from "vitest";
import {
  accountCooldownDescription,
  cooldownSentence,
  cooldownToastCopy,
  describeCooldownReason,
  isModelScopedCooldown,
  isOneOffAllowanceUsedUp,
  modelScopedCooldownLabel,
  modelScopedCooldownSentence,
} from "@/lib/cooldown-copy";
import { tileCaptionText, tileStateWords } from "@/components/shell/provider-status/tile-state";

// "Back in 3 hours" is said only while the account is back on the same local day; past local midnight the product says
// "Back tomorrow at ..." (formatRelativeInstant). A UTC noon is 21:00 at UTC+9 and tomorrow 02:00 at UTC+14, so the
// "now" of these cases is 09:00 on the machine's own calendar, which keeps every case below it on one local day in any
// time zone. `cooldownSentence` takes its clock as an argument, so nothing needs freezing.
const NOW = new Date(2026, 10, 17, 9, 0, 0).getTime();
const MIN = 60_000;

describe("the operator's words for a cooldown", () => {
  it("turns the runtime's codes into plain words", () => {
    expect(describeCooldownReason("weekly-limit")).toBe("weekly usage limit reached");
    expect(describeCooldownReason("5h-limit")).toBe("5h usage limit reached");
    expect(describeCooldownReason("rate-limit-burst")).toBe("rate limited repeatedly");
    expect(describeCooldownReason("rate-limit")).toBe("rate limited repeatedly");
  });

  it("says it as one sentence with when the account is back, and never prints the code", () => {
    const line = cooldownSentence("weekly-limit", NOW + 3 * 60 * MIN, NOW);
    expect(line).toBe("Weekly usage limit reached. Back in 3 hours.");
    expect(line).not.toContain("weekly-limit");
    expect(cooldownSentence("rate-limit-burst", NOW + 9 * MIN, NOW)).toBe("Rate limited repeatedly. Back in 9 minutes.");
  });

  it("says Cooling when it has no reason, and any moment when the time has come", () => {
    expect(cooldownSentence(undefined, NOW + 3 * 60 * MIN, NOW)).toBe("Cooling. Back in 3 hours.");
    expect(cooldownSentence("weekly-limit", NOW - MIN, NOW)).toBe("Weekly usage limit reached. Back any moment.");
  });

  it("formats a used-up Player One AI plan toast without internal provider id or a false Back around time", () => {
    const THIRTY_ONE_DAYS = 31 * 24 * 60 * MIN;
    const toast = cooldownToastCopy(
      {
        profileId: "player-one-provider:plan-free-trial",
        provider: "player-one-provider",
        label: "Player One · Free trial",
        until: NOW + THIRTY_ONE_DAYS,
        reason: "plan-limit",
      },
      NOW,
    );
    expect(toast).toEqual({
      title: "Player One · Free trial paused",
      description: "Plan allowance used up.",
    });
    expect(toast.title).not.toContain("player-one-provider");
    expect(toast.description).not.toMatch(/back/i);

    const fallbackLabel = cooldownToastCopy(
      {
        profileId: "player-one-provider:plan-free-trial",
        provider: "player-one-provider",
        label: "plan-free-trial",
        until: NOW + THIRTY_ONE_DAYS,
        reason: "plan-limit",
      },
      NOW,
    );
    expect(fallbackLabel).toEqual({
      title: "Player One AI paused",
      description: "Plan allowance used up.",
    });
  });

  it("gives a used-up trial allowance no time it is back, and keeps a paid plan's reset", () => {
    const trial = { profileId: "player-one-trial:plan-free-trial", reason: "plan-limit", until: NOW + 31 * 24 * 60 * MIN };
    expect(isOneOffAllowanceUsedUp(trial)).toBe(true);
    expect(accountCooldownDescription(trial, NOW)).toBe("Allowance used up.");
    expect(tileCaptionText({ kind: "paused", until: trial.until, usedUp: true }, NOW)).toBe("used up");
    expect(tileStateWords({ kind: "paused", until: trial.until, usedUp: true }, NOW)).toBe("paused, allowance used up");

    const paid = { profileId: "player-one-provider:plan-pro", reason: "plan-limit", until: NOW + 3 * 60 * MIN };
    expect(isOneOffAllowanceUsedUp(paid)).toBe(false);
    expect(accountCooldownDescription(paid, NOW)).toBe("Plan usage limit reached. Back in 3 hours.");
    // A burst of requests on the trial passes, so it says when.
    expect(isOneOffAllowanceUsedUp({ ...trial, reason: "rate-limit-burst" })).toBe(false);
    expect(isOneOffAllowanceUsedUp({ ...trial, reason: "rate-limit" })).toBe(false);
    // A window that resets says when, on a trial too.
    expect(isOneOffAllowanceUsedUp({ ...trial, reason: "day-limit" })).toBe(false);
  });

  it("uses providerDisplayName and relative cooldown sentence for non-plan providers", () => {
    const keyed = cooldownToastCopy(
      {
        profileId: "player-one-provider:default",
        provider: "player-one-provider",
        label: "default",
        until: NOW + 2 * 60 * MIN,
        reason: "weekly-limit",
      },
      NOW,
    );
    expect(keyed).toEqual({
      title: "Player One Provider (default) paused",
      description: "Weekly usage limit reached. Back in 2 hours.",
    });

    const claude = cooldownToastCopy(
      {
        profileId: "anthropic:work",
        provider: "anthropic",
        label: "work",
        until: NOW + 3 * 60 * MIN,
        reason: "weekly-limit",
      },
      NOW,
    );
    expect(claude).toEqual({
      title: "Claude (work) paused",
      description: "Weekly usage limit reached. Back in 3 hours.",
    });
  });

  it("formats model-scoped cooldowns cleanly without claiming the account is skipped", () => {
    const modelCooldown = {
      reason: "model_cooldown",
      until: NOW + 3 * 60 * MIN,
      scope: "model" as const,
      models: ["claude-opus-5-5"],
    };
    expect(isModelScopedCooldown(modelCooldown)).toBe(true);
    expect(modelScopedCooldownLabel(modelCooldown)).toBe("1 model cooling");
    expect(modelScopedCooldownSentence(modelCooldown, NOW)).toBe(
      "claude-opus-5-5 cooling for 3 hours; other models still serve.",
    );
    expect(accountCooldownDescription(modelCooldown, NOW)).toBe(
      "claude-opus-5-5 cooling for 3 hours; other models still serve.",
    );

    const multiModel = {
      reason: "model_cooldown",
      until: NOW + 5 * 24 * 60 * MIN,
      models: ["claude-opus-5-5", "claude-sonnet-5-5"],
    };
    expect(isModelScopedCooldown(multiModel)).toBe(true);
    expect(modelScopedCooldownLabel(multiModel)).toBe("2 models cooling");
    expect(modelScopedCooldownSentence(multiModel, NOW)).toMatch(
      /^claude-opus-5-5, claude-sonnet-5-5 cooling until .+; other models still serve\.$/,
    );

    // Account-wide cooldown (legacy shape without scope/models) remains unchanged.
    const accountCooldown = {
      reason: "weekly-limit",
      until: NOW + 3 * 60 * MIN,
    };
    expect(isModelScopedCooldown(accountCooldown)).toBe(false);
    expect(accountCooldownDescription(accountCooldown, NOW)).toBe("Weekly usage limit reached. Back in 3 hours.");
    expect(describeCooldownReason("model_cooldown")).toBe("model cooling");
  });
});

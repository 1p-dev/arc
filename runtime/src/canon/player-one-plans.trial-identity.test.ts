/**
 * The hidden model's identity is stripped for the trial's row only (T-1207, two Player One extensions): the
 * synthesised Player One Trial entry copies Player One Provider's facts, so a client must still never see the real
 * model behind `player-one-trial/player-one-ai`, while Player One Provider's own rows show as they are.
 */
import { describe, expect, it } from "vitest";
import { withoutPlanModelIdentity } from "./player-one-plans.js";

const row = (provider: string, id: string) => ({
  provider,
  id,
  api: "anthropic-messages",
  canonicalRef: "anthropic/claude-haiku-5-5",
  maker: "anthropic",
  upstream: "anthropic",
  cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
});

describe("withoutPlanModelIdentity", () => {
  it("strips the trial's row of every field that names its real model, at no cost", () => {
    const shown = withoutPlanModelIdentity(row("player-one-trial", "player-one-ai")) as Record<string, unknown>;
    expect(shown).not.toHaveProperty("api");
    expect(shown).not.toHaveProperty("canonicalRef");
    expect(shown).not.toHaveProperty("maker");
    expect(shown).not.toHaveProperty("upstream");
    expect(shown.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("leaves Player One Provider's rows as they are, the old trial id included (it names no hidden model there)", () => {
    const own = row("player-one-provider", "claude-haiku-5-5");
    expect(withoutPlanModelIdentity(own)).toBe(own);
    const legacy = row("player-one-provider", "player-one-ai");
    expect(withoutPlanModelIdentity(legacy)).toBe(legacy);
  });
});

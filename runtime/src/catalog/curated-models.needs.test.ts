import { describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import {
  cheapestCuratedChatModelForProvider,
  curatedPicksForNeed,
  isModelNeed,
  MODEL_NEEDS,
  NEED_POWER_FLOOR,
  NEED_SPEED_FLOOR,
  pickEffort,
} from "./curated-models.js";

// Behaviour on the fixture only (router-testing): the {L7} fixture providers carry
// grades and prices chosen for these cases, so a real row moving cannot break them.
useFixtureCatalogue();

const API = fixtureModel("l7-flagship").provider;
const PLAN = fixtureModel("plan-strong").provider;
const TRIAL = fixtureModel("trial-free").provider;
const OFF = fixtureModel("off-think").provider;
const ALL = [API, PLAN, TRIAL];

const refs = (picks: Array<{ provider: string; id: string; effort?: string }>) =>
  picks.map((pick) => `${pick.provider}/${pick.id}${pick.effort ? `[${pick.effort}]` : ""}`);

describe("the needs", () => {
  it("are default, fast and cheap", () => {
    expect(MODEL_NEEDS).toEqual(["default", "fast", "cheap"]);
    expect(isModelNeed("cheap")).toBe(true);
    expect(isModelNeed("lowest")).toBe(false);
    expect(NEED_POWER_FLOOR).toEqual({ cheap: 2, fast: 4 });
    expect(NEED_SPEED_FLOOR).toEqual({ cheap: 1 });
  });

  it("turn a row under cheap's speed floor away from cheap, however low its price", () => {
    // l7-slow is the provider's cheapest row that clears cheap's power floor (cost 1, power 3), and speed 0.
    const cheap = refs(curatedPicksForNeed("cheap", { providers: [API] }));
    expect(cheap).not.toContain(`${API}/l7-slow`);
    expect(cheap[0]).toBe(`${API}/l7-small`);
    expect(cheapestCuratedChatModelForProvider(API)).toBe("l7-small");
  });
});

describe("the effort a pick runs a row at", () => {
  const spec = (levels: Array<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive">) => ({
    levels,
    native: levels[0],
    default: levels[levels.length - 1],
  });

  it("is the lowest rung when that is minimal or low", () => {
    expect(pickEffort(spec(["off", "low", "medium", "high"]))).toBe("low");
    expect(pickEffort(spec(["high", "minimal", "off"]))).toBe("minimal");
    expect(pickEffort(spec(["low", "high", "max"]))).toBe("low");
  });

  it("is off when the lowest rung is higher and the row can turn thinking off", () => {
    expect(pickEffort(spec(["off", "high"]))).toBe("off");
    expect(pickEffort(spec(["off", "high", "max"]))).toBe("off");
    expect(pickEffort(spec(["off", "adaptive"]))).toBe("off");
  });

  it("is the lowest rung when thinking cannot be turned off", () => {
    expect(pickEffort(spec(["high", "max"]))).toBe("high");
    expect(pickEffort(spec(["max"]))).toBe("max");
  });

  it("is nothing for a row with no control, which runs at its own default", () => {
    expect(pickEffort(spec(["off"]))).toBeUndefined();
    expect(pickEffort(spec(["adaptive"]))).toBeUndefined();
  });
});

describe("the power a pick checks its floor against", () => {
  it("is the row at the effort it runs: powerOff at off where measured, else one point lower", () => {
    // off-think and off-deep both grade power 4. off-think is measured at 4 with thinking off, so
    // it clears fast's floor; off-deep is counted at 3 and does not. off-adaptive (3) is counted at 2,
    // just clearing cheap's floor. off-lowrung runs at low and keeps its 4.
    expect(refs(curatedPicksForNeed("fast", { providers: [OFF] }))).toEqual([
      `${OFF}/off-think[off]`,
      `${OFF}/off-lowrung[low]`,
      `${OFF}/off-only-high[high]`,
    ]);
    expect(refs(curatedPicksForNeed("cheap", { providers: [OFF] }))).toEqual([
      `${OFF}/off-adaptive[off]`,
      `${OFF}/off-deep[off]`,
      `${OFF}/off-think[off]`,
      `${OFF}/off-lowrung[low]`,
      `${OFF}/off-only-high[high]`,
    ]);
  });
});

describe("the cheap pick", () => {
  it("takes the lowest cost that clears the power floor, then the faster, and never a per-token row before a plan row", () => {
    // plan-quick and plan-strong cost nothing; l7-small (3) undercuts l7-mini (4) and the flagship (9).
    // l7-tiny is cheaper still but below the floor, and l7-ungraded carries no grades.
    expect(refs(curatedPicksForNeed("cheap", { providers: ALL }))).toEqual([
      `${PLAN}/plan-quick`,
      `${PLAN}/plan-strong[low]`,
      `${API}/l7-small`,
      `${API}/l7-mini[low]`,
      `${API}/l7-flagship[low]`,
    ]);
  });

  it("counts a provider served on a plan as costing nothing, and among plan rows takes the one that spends the quota slower", () => {
    // Every row now costs nothing per token, so the list price stands in for quota: the plan's own
    // rows (list 0) first, then l7-small (3) before l7-mini (4) and the flagship (9).
    expect(refs(curatedPicksForNeed("cheap", { providers: ALL, servedOnPlan: new Set([API]) }))).toEqual([
      `${PLAN}/plan-quick`,
      `${API}/l7-small`,
      `${PLAN}/plan-strong[low]`,
      `${API}/l7-mini[low]`,
      `${API}/l7-flagship[low]`,
    ]);
    // Fast still goes by speed first among the rows that cost nothing.
    expect(refs(curatedPicksForNeed("fast", { providers: ALL, servedOnPlan: new Set([API]) }))[0]).toBe(
      `${API}/l7-mini[low]`,
    );
  });
});

describe("the fast pick", () => {
  it("takes rows that cost nothing first, then the fastest that clears its higher floor", () => {
    // l7-small (power 3) clears cheap's floor but not fast's; l7-mini is the fastest per-token row.
    expect(refs(curatedPicksForNeed("fast", { providers: ALL }))).toEqual([
      `${PLAN}/plan-quick`,
      `${PLAN}/plan-strong[low]`,
      `${API}/l7-mini[low]`,
      `${API}/l7-flagship[low]`,
    ]);
  });

  it("falls to per-token rows only when no plan row is connected", () => {
    expect(refs(curatedPicksForNeed("fast", { providers: [API] }))).toEqual([
      `${API}/l7-mini[low]`,
      `${API}/l7-flagship[low]`,
    ]);
  });
});

describe("what a need never picks", () => {
  it("never chooses a provider whose terms rule out unattended work, however fast and free", () => {
    for (const need of ["cheap", "fast"] as const) {
      expect(curatedPicksForNeed(need, { providers: [TRIAL] }), need).toEqual([]);
      expect(
        curatedPicksForNeed(need, { providers: ALL }).some((pick) => pick.provider === TRIAL),
        need,
      ).toBe(false);
    }
  });

  it("answers nothing for providers it does not know, or none", () => {
    expect(curatedPicksForNeed("cheap", { providers: ["no-such-provider"] })).toEqual([]);
    expect(curatedPicksForNeed("cheap", { providers: [] })).toEqual([]);
  });

  it("hands each caller its own copy, so a caller's edit cannot leak into the next answer", () => {
    const first = curatedPicksForNeed("cheap", { providers: ALL });
    first[0].id = "edited";
    expect(curatedPicksForNeed("cheap", { providers: ALL })[0]?.id).toBe("plan-quick");
  });
});

describe("the cheap need for one provider", () => {
  it("is the cheap pick with only that provider in play, as an id", () => {
    for (const provider of [API, PLAN]) {
      const pick = curatedPicksForNeed("cheap", { providers: [provider] })[0];
      expect(pick).toBeDefined();
      expect(cheapestCuratedChatModelForProvider(provider)).toBe(pick?.id);
    }
    expect(cheapestCuratedChatModelForProvider(API)).toBe("l7-small");
  });

  it("is the same whether or not the provider is served on a plan", () => {
    expect(curatedPicksForNeed("cheap", { providers: [API], servedOnPlan: new Set([API]) })[0]?.id).toBe(
      cheapestCuratedChatModelForProvider(API),
    );
  });

  it("is nothing for a provider whose terms rule out unattended work, or one the catalogue does not know", () => {
    expect(cheapestCuratedChatModelForProvider(TRIAL)).toBeUndefined();
    expect(cheapestCuratedChatModelForProvider("player-one-fixture-not-a-provider")).toBeUndefined();
  });
});

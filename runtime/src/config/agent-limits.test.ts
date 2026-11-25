import { describe, expect, it } from "vitest";
import { TURN_BUDGET_STATIC_SUM, resolveMaxConcurrentTurns } from "./agent-limits.js";
import { TURN_BUDGET_MIN, TURN_BUDGET_PER_CORE } from "./turn-limit-table.js";
import type { PlayerOneConfig } from "./types.js";

function cfgWith(maxConcurrentTurns?: number): PlayerOneConfig {
  return { agents: { defaults: { maxConcurrentTurns } } } as PlayerOneConfig;
}

describe("resolveMaxConcurrentTurns", () => {
  it("derives 8 per core with a floor of 4", () => {
    expect(resolveMaxConcurrentTurns(undefined, 1)).toBe(1 * TURN_BUDGET_PER_CORE);
    expect(resolveMaxConcurrentTurns(undefined, 2)).toBe(2 * TURN_BUDGET_PER_CORE);
    expect(resolveMaxConcurrentTurns(undefined, 0.25)).toBe(TURN_BUDGET_MIN);
    expect(resolveMaxConcurrentTurns(undefined, 0.5)).toBe(TURN_BUDGET_MIN);
  });

  it("fails open (null) at or above the static lane sum, and on unknown CPU limits", () => {
    // 4.25 cores -> 34 >= 34: derivation would not narrow anything.
    expect(resolveMaxConcurrentTurns(undefined, 4.25)).toBeNull();
    expect(resolveMaxConcurrentTurns(undefined, 16)).toBeNull();
    expect(resolveMaxConcurrentTurns(undefined, null)).toBeNull();
    expect(resolveMaxConcurrentTurns(undefined, undefined)).toBeNull();
    expect(resolveMaxConcurrentTurns(undefined, Number.NaN)).toBeNull();
    expect(resolveMaxConcurrentTurns(undefined, 0)).toBeNull();
    expect(resolveMaxConcurrentTurns(undefined, -1)).toBeNull();
  });

  it("narrows a four-core box by the two turns its lanes could run beyond 8 per core", () => {
    // 4 cores -> 32 < 34. Below the visitor lane's arrival the sum was 30 and
    // this box had no budget; with default widths the budget still cannot bind
    // unless visitors are running, because every other lane sums to 30.
    expect(resolveMaxConcurrentTurns(undefined, 4)).toBe(32);
  });

  it("explicit config wins over derivation, even above the static sum", () => {
    expect(resolveMaxConcurrentTurns(cfgWith(2), 16)).toBe(2);
    expect(resolveMaxConcurrentTurns(cfgWith(50), 1)).toBe(50);
    expect(resolveMaxConcurrentTurns(cfgWith(2.9), null)).toBe(2);
  });

  it("static sum matches the documented lane widths", () => {
    // main 6 + subagent 15 + engram 8 + cron 1 (#223 audit trail), and the
    // public links' visitor lane 4: every lane `applyGatewayLaneConcurrency`
    // registers, or a box whose derived budget lands between the stale sum and
    // the true one is told the budget is moot while it could still narrow.
    expect(TURN_BUDGET_STATIC_SUM).toBe(34);
  });
});

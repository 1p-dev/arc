import { describe, expect, it } from "vitest";
import {
  TURN_BUDGET_MIN,
  TURN_BUDGET_PER_CORE,
  TURN_BUDGET_STATIC_SUM,
  resolveMaxConcurrentTurns,
} from "./agent-limits.js";
import type { OpenClawConfig } from "./types.js";

function cfgWith(maxConcurrentTurns?: number): OpenClawConfig {
  return { agents: { defaults: { maxConcurrentTurns } } } as OpenClawConfig;
}

describe("resolveMaxConcurrentTurns", () => {
  it("derives 8 per core with a floor of 4", () => {
    expect(resolveMaxConcurrentTurns(undefined, 1)).toBe(1 * TURN_BUDGET_PER_CORE);
    expect(resolveMaxConcurrentTurns(undefined, 2)).toBe(2 * TURN_BUDGET_PER_CORE);
    expect(resolveMaxConcurrentTurns(undefined, 0.25)).toBe(TURN_BUDGET_MIN);
    expect(resolveMaxConcurrentTurns(undefined, 0.5)).toBe(TURN_BUDGET_MIN);
  });

  it("fails open (null) at or above the static lane sum, and on unknown CPU limits", () => {
    // 4 cores -> 32 >= 30: derivation would not narrow anything.
    expect(resolveMaxConcurrentTurns(undefined, 4)).toBeNull();
    expect(resolveMaxConcurrentTurns(undefined, 16)).toBeNull();
    expect(resolveMaxConcurrentTurns(undefined, null)).toBeNull();
    expect(resolveMaxConcurrentTurns(undefined, undefined)).toBeNull();
    expect(resolveMaxConcurrentTurns(undefined, Number.NaN)).toBeNull();
    expect(resolveMaxConcurrentTurns(undefined, 0)).toBeNull();
    expect(resolveMaxConcurrentTurns(undefined, -1)).toBeNull();
  });

  it("explicit config wins over derivation, even above the static sum", () => {
    expect(resolveMaxConcurrentTurns(cfgWith(2), 16)).toBe(2);
    expect(resolveMaxConcurrentTurns(cfgWith(50), 1)).toBe(50);
    expect(resolveMaxConcurrentTurns(cfgWith(2.9), null)).toBe(2);
  });

  it("static sum matches the documented lane widths", () => {
    // main 6 + subagent 15 + engram 8 + cron 1 (#223 audit trail).
    expect(TURN_BUDGET_STATIC_SUM).toBe(30);
  });
});

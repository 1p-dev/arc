import { describe, expect, it } from "vitest";
import { PlayerOneSchema } from "../config/zod-schema.js";
import {
  DEFAULT_BROWSER_WATCHDOG_ACTION_BUDGET_MS,
  DEFAULT_BROWSER_WATCHDOG_MEMORY_CAP_MB,
  resolveBrowserConfig,
  resolveBrowserWatchdogPolicy,
} from "./config.js";

const MiB = 1024 * 1024;

describe("browser watchdog config", () => {
  it("is on by default, with a budget and a cap", () => {
    expect(resolveBrowserWatchdogPolicy(undefined)).toEqual({
      enabled: true,
      actionBudgetMs: DEFAULT_BROWSER_WATCHDOG_ACTION_BUDGET_MS,
      memoryCapBytes: DEFAULT_BROWSER_WATCHDOG_MEMORY_CAP_MB * MiB,
    });
    expect(resolveBrowserConfig(undefined).watchdog).toEqual(resolveBrowserWatchdogPolicy(undefined));
  });

  it("takes an operator budget and cap", () => {
    expect(resolveBrowserWatchdogPolicy({ watchdog: { actionBudgetMs: 20_000, memoryCapMb: 512 } })).toEqual({
      enabled: true,
      actionBudgetMs: 20_000,
      memoryCapBytes: 512 * MiB,
    });
  });

  it("reads a zero cap as the cap disabled, not as a cap of nothing", () => {
    expect(resolveBrowserWatchdogPolicy({ watchdog: { memoryCapMb: 0 } }).memoryCapBytes).toBe(null);
  });

  it("ignores a budget that is not a usable number", () => {
    for (const actionBudgetMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveBrowserWatchdogPolicy({ watchdog: { actionBudgetMs } }).actionBudgetMs).toBe(
        DEFAULT_BROWSER_WATCHDOG_ACTION_BUDGET_MS,
      );
    }
  });

  it("is disabled only by an explicit false", () => {
    expect(resolveBrowserWatchdogPolicy({ watchdog: { enabled: false } }).enabled).toBe(false);
    expect(resolveBrowserWatchdogPolicy({ watchdog: {} }).enabled).toBe(true);
  });

  it("is accepted by the config schema and rejects an unknown key", () => {
    const parsed = PlayerOneSchema.safeParse({
      browser: { watchdog: { enabled: true, actionBudgetMs: 45_000, memoryCapMb: 1024 } },
    });
    expect(parsed.success).toBe(true);
    expect(PlayerOneSchema.safeParse({ browser: { watchdog: { budgetMs: 45_000 } } }).success).toBe(false);
    expect(PlayerOneSchema.safeParse({ browser: { watchdog: { memoryCapMb: -1 } } }).success).toBe(false);
  });
});

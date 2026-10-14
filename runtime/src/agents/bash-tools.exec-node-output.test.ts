// The three limits a Sidekick run has to keep apart: what the computer is
// told to cap the run at, what the result shows, and what stays pageable.
// Conflating the first two is the defect this module was written to end -- a
// small `maxOutput` used to make the computer discard the rest at the source,
// so `process log` had nothing to page and the output was gone for good.

import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_NODE_RETAIN_MS,
  DEFAULT_NODE_SHOWN_CHARS,
  NODE_OUTPUT_HARD_CLAMP_BYTES,
  formatByteCap,
  formatCount,
  formatRetention,
  resolveNodeOutputLimits,
  resolveNodeWireClampBytes,
  splitShownBudget,
} from "./bash-tools.exec-node-output.js";

const ENV_KEYS = ["PLAYER_ONE_NODE_OUTPUT_CHARS", "PLAYER_ONE_NODE_RETAIN_CHARS", "PLAYER_ONE_NODE_RETAIN_MS"] as const;

afterEach(() => {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
});

describe("resolveNodeOutputLimits", () => {
  it("defaults to a small shown budget and the full run retained", () => {
    const limits = resolveNodeOutputLimits();
    expect(limits.shownChars).toBe(DEFAULT_NODE_SHOWN_CHARS);
    expect(limits.retainChars).toBe(NODE_OUTPUT_HARD_CLAMP_BYTES);
    expect(limits.retainMs).toBe(DEFAULT_NODE_RETAIN_MS);
  });

  it("takes config over environment, and environment over the defaults", () => {
    process.env.PLAYER_ONE_NODE_OUTPUT_CHARS = "4000";
    process.env.PLAYER_ONE_NODE_RETAIN_MS = "120000";
    expect(resolveNodeOutputLimits().shownChars).toBe(4_000);
    expect(resolveNodeOutputLimits().retainMs).toBe(120_000);
    expect(resolveNodeOutputLimits({ defaultOutputChars: 9_000 }).shownChars).toBe(9_000);
  });

  it("clamps a configured value rather than honouring an absurd one", () => {
    expect(resolveNodeOutputLimits({ defaultOutputChars: 50_000_000 }).shownChars).toBe(NODE_OUTPUT_HARD_CLAMP_BYTES);
    expect(resolveNodeOutputLimits({ retainOutputBytesPerSession: 1 }).retainChars).toBe(1_000);
    // Retention is gateway memory, so it has a ceiling as well as a floor.
    expect(resolveNodeOutputLimits({ retainOutputMs: 24 * 60 * 60 * 1000 }).retainMs).toBe(3 * 60 * 60 * 1000);
  });
});

describe("resolveNodeWireClampBytes", () => {
  it("asks for the whole run when the model asked for nothing in particular", () => {
    expect(resolveNodeWireClampBytes(undefined)).toBe(NODE_OUTPUT_HARD_CLAMP_BYTES);
  });

  it("asks the computer for less only when the model asked for less", () => {
    expect(resolveNodeWireClampBytes(2_000)).toBe(2_000);
    expect(resolveNodeWireClampBytes(50_000_000)).toBe(NODE_OUTPUT_HARD_CLAMP_BYTES);
    expect(resolveNodeWireClampBytes(1)).toBe(1_000);
  });
});

describe("splitShownBudget", () => {
  it("shows both streams whole when they fit", () => {
    expect(splitShownBudget(100, 50, 1_000)).toEqual({ stdout: 100, stderr: 50 });
  });

  it("guarantees stderr its half so a chatty stdout cannot hide the reason", () => {
    expect(splitShownBudget(10_000, 10_000, 1_000)).toEqual({ stdout: 500, stderr: 500 });
    expect(splitShownBudget(10_000, 30, 1_000)).toEqual({ stdout: 970, stderr: 30 });
  });

  it("gives stderr the budget stdout leaves behind", () => {
    expect(splitShownBudget(200, 10_000, 1_000)).toEqual({ stdout: 200, stderr: 800 });
  });

  it("spends nothing when there is nothing to spend", () => {
    expect(splitShownBudget(10_000, 10_000, 0)).toEqual({ stdout: 0, stderr: 0 });
  });
});

describe("formatting", () => {
  it("groups digits without depending on host locale data", () => {
    expect(formatCount(812_340)).toBe("812,340");
    expect(formatCount(999)).toBe("999");
    expect(formatCount(1_000)).toBe("1,000");
  });

  it("names a cap the way a person would say it", () => {
    expect(formatByteCap(5_000_000)).toBe("5 MB");
    expect(formatByteCap(1_500_000)).toBe("1.5 MB");
    expect(formatByteCap(20_000)).toBe("20 kB");
    expect(formatByteCap(400)).toBe("400 bytes");
  });

  it("names retention in the units the skill uses", () => {
    expect(formatRetention(30 * 60 * 1000)).toBe("30 min");
    expect(formatRetention(3 * 60 * 60 * 1000)).toBe("3 hours");
  });
});

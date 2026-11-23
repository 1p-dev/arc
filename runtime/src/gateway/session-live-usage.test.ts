import { describe, expect, it } from "vitest";
import { harnessTurnUsageField, NO_HARNESS_ROW_USAGE } from "../sessions/harness-turn-usage.js";
import { LiveSessionUsageTracker } from "./session-live-usage.js";

function assistantMessage(params: {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost: number;
}) {
  return {
    role: "assistant",
    usage: {
      input: params.input,
      output: params.output,
      cacheRead: params.cacheRead ?? 0,
      cacheWrite: params.cacheWrite ?? 0,
      cost: { total: params.cost },
    },
  };
}

describe("LiveSessionUsageTracker", () => {
  it("derives the prompt snapshot and accumulates current-run cost without transcript reads", () => {
    const tracker = new LiveSessionUsageTracker();
    const base = { updatedAt: 10, estimatedCostUsd: 0.01 };

    expect(
      tracker.observe({
        sessionKey: "agent:main:main",
        messageId: "message-1",
        message: assistantMessage({
          input: 2_000,
          output: 400,
          cacheRead: 300,
          cacheWrite: 100,
          cost: 0.0042,
        }),
        base,
      }),
    ).toEqual({
      inputTokens: 2_000,
      outputTokens: 400,
      totalTokens: 2_400,
      totalTokensFresh: true,
      estimatedCostUsd: 0.0142,
    });

    expect(
      tracker.observe({
        sessionKey: "agent:main:main",
        messageId: "message-2",
        message: assistantMessage({ input: 500, output: 50, cost: 0.001 }),
        base,
      })?.estimatedCostUsd,
    ).toBeCloseTo(0.0152);
  });

  it("does not count a duplicate durable message twice", () => {
    const tracker = new LiveSessionUsageTracker();
    const params = {
      sessionKey: "agent:main:main",
      messageId: "message-1",
      message: assistantMessage({ input: 100, output: 10, cost: 0.002 }),
      base: { updatedAt: 10, estimatedCostUsd: 0.01 },
    };

    tracker.observe(params);
    expect(tracker.observe(params)?.estimatedCostUsd).toBeCloseTo(0.012);
  });

  it("rebases when the durable session row advances", () => {
    const tracker = new LiveSessionUsageTracker();
    const firstMessage = assistantMessage({ input: 100, output: 10, cost: 0.002 });

    tracker.observe({
      sessionKey: "agent:main:main",
      messageId: "message-1",
      message: firstMessage,
      base: { updatedAt: 10, estimatedCostUsd: 0.01 },
    });

    expect(
      tracker.observe({
        sessionKey: "agent:main:main",
        messageId: "message-2",
        message: assistantMessage({ input: 200, output: 20, cost: 0.003 }),
        base: { updatedAt: 20, estimatedCostUsd: 0.012 },
      })?.estimatedCostUsd,
    ).toBeCloseTo(0.015);
  });

  // A coding harness's reply carries its turn's calls summed in a field of its own, and its `usage` is none: the live
  // session figures, which read a message's usage as a prompt's size, see nothing for it (`sessions/harness-turn-usage.ts`).
  it("reads nothing from a coding harness's reply, whatever turn usage it carries for the footer", () => {
    const tracker = new LiveSessionUsageTracker();
    const seen = tracker.observe({
      sessionKey: "agent:claude:acp:h1",
      messageId: "harness-reply",
      message: {
        role: "assistant",
        usage: { ...NO_HARNESS_ROW_USAGE },
        ...harnessTurnUsageField({
          calls: 4,
          input: 6_000,
          output: 900,
          cacheRead: 40_000,
          cacheWrite: 0,
          costUsd: 0.1,
        }),
      },
      base: { updatedAt: 10 },
    });

    expect(seen).toMatchObject({ inputTokens: 0, outputTokens: 0 });
    expect(seen?.totalTokens).toBeUndefined();
    expect(seen?.estimatedCostUsd).toBeUndefined();
  });
});

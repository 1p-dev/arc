/**
 * The call mode (voice routing phase 3): realtime or chained, the agent's own (`callMode`, else an older file's Fast
 * voice switch), else the installation's (`agents.defaults.callMode`, chained unset); a realtime call runs on the
 * Realtime list's first row that can serve, and runs chained when none can.
 */
import { describe, expect, it } from "vitest";
import type { KindOrder } from "../../agents/routing/kind-resolver.js";
import { agentCallMode, callModeOf, realtimeCallChoice } from "./realtime.js";

const order =
  (keys: string[]) =>
  (_connected: readonly string[]): KindOrder =>
    ({
      routable: [],
      notRoutable: [],
      off: [],
      customised: false,
      candidates: keys.map((key) => ({ key, provider: key.split("/")[0] })),
      passedOver: [],
    }) as unknown as KindOrder;

describe("the call mode", () => {
  it("is the agent's own, its older Fast voice switch read as realtime, else none", () => {
    expect(agentCallMode({ callMode: "chained", realtimeMode: true })).toBe("chained");
    expect(agentCallMode({ callMode: "realtime" })).toBe("realtime");
    expect(agentCallMode({ realtimeMode: true })).toBe("realtime");
    expect(agentCallMode({ realtimeMode: false })).toBeUndefined();
    expect(agentCallMode(null)).toBeUndefined();
  });

  it("falls to the installation's, chained unless it is set", () => {
    expect(callModeOf({}, {})).toEqual({ mode: "chained", decidedBy: "config" });
    expect(callModeOf({ agents: { defaults: { callMode: "realtime" } } }, {})).toEqual({
      mode: "realtime",
      decidedBy: "config",
    });
    expect(callModeOf({ agents: { defaults: { callMode: "realtime" } } }, { callMode: "chained" })).toEqual({
      mode: "chained",
      decidedBy: "agent",
    });
  });
});

describe("a realtime call's model", () => {
  it("is the Realtime list's first row that can serve, with who chose realtime", () => {
    expect(
      realtimeCallChoice({}, { callMode: "realtime" }, ["openai"], order(["openai/gpt-realtime-x"])),
    ).toMatchObject({
      provider: "openai",
      model: "gpt-realtime-x",
      decidedBy: "fast-voice",
    });
    expect(
      realtimeCallChoice({ agents: { defaults: { callMode: "realtime" } } }, {}, ["openai"], order(["openai/m"])),
    ).toMatchObject({ model: "m", decidedBy: "config" });
  });

  it("is none for a chained call, or when no row can serve, so the call runs chained", () => {
    expect(realtimeCallChoice({}, {}, ["openai"], order(["openai/m"]))).toBeUndefined();
    expect(realtimeCallChoice({}, { callMode: "realtime" }, [], order([]))).toBeUndefined();
  });
});

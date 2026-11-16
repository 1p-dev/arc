/**
 * The call mode (voice routing phase 3): realtime or chained, the agent's own (`callMode`, else an older file's Fast
 * voice switch), else the installation's (`agents.defaults.callMode`, chained unset); a realtime call runs on the
 * Realtime list's first row that can serve, and runs chained when none can.
 */
import { describe, expect, it } from "vitest";
import type { KindOrder } from "../../agents/routing/kind-resolver.js";
import { agentCallMode, callModeOf, realtimeCallChoice, realtimeVoiceFor } from "./realtime.js";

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

// Fast voice on any provider (2026-11-16): a realtime call runs on its row's provider, and an agent whose own voice is
// on a provider with a row that can serve runs on that provider's row (Arc coordinator: the per-agent path).
describe("a realtime call on another provider", () => {
  it("runs on the row's provider, with that provider's voice", () => {
    expect(realtimeCallChoice({}, { callMode: "realtime" }, ["xai"], order(["xai/grok-voice-think-fast-2.0"]))).toEqual(
      {
        provider: "xai",
        model: "grok-voice-think-fast-2.0",
        voice: "eve",
        decidedBy: "fast-voice",
      },
    );
  });

  it("takes the agent's own voice provider's row over the list's first, with its own voice when the model speaks it", () => {
    const both = order(["openai/gpt-realtime-x", "xai/grok-voice-think-fast-2.0"]);
    expect(
      realtimeCallChoice({}, { callMode: "realtime", ttsProvider: "xai", ttsVoiceId: "Rex" }, ["openai", "xai"], both),
    ).toMatchObject({ provider: "xai", model: "grok-voice-think-fast-2.0", voice: "rex" });
    // An agent whose own voice is elsewhere, or whose provider has no row that serves, takes the list's first.
    expect(
      realtimeCallChoice({}, { callMode: "realtime", ttsProvider: "elevenlabs" }, ["openai", "xai"], both),
    ).toMatchObject({ provider: "openai", model: "gpt-realtime-x" });
    expect(
      realtimeCallChoice({}, { callMode: "realtime", ttsProvider: "xai" }, ["openai"], order(["openai/m"])),
    ).toMatchObject({ provider: "openai", model: "m" });
  });

  it("speaks the provider's default voice when the agent's own is not one the model has", () => {
    expect(realtimeVoiceFor({ ttsProvider: "xai", ttsVoiceId: "not-a-grok-voice" }, "xai")).toBe("eve");
    expect(realtimeVoiceFor({ ttsProvider: "openai", ttsVoiceId: "eve" }, "xai")).toBe("eve");
    expect(realtimeVoiceFor({ ttsProvider: "openai", ttsVoiceId: "cedar" })).toBe("cedar");
  });
});

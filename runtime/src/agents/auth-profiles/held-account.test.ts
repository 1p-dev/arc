import { describe, expect, it } from "vitest";
import { asksHeldAccountAtRest, isPausedByArcAlone } from "./held-account.js";
import type { AuthProfileStore, ProfileUsageStats } from "./types.js";

const NOW = 1_798_110_000_000;
const LATER = NOW + 60_000;
const ID = "openai-codex:work";

function store(stats: ProfileUsageStats): AuthProfileStore {
  return { version: 1, profiles: {}, usageStats: { [ID]: stats } };
}

describe("isPausedByArcAlone", () => {
  it("is true for Arc's pause after an error", () => {
    expect(isPausedByArcAlone(store({ cooldownUntil: LATER, failureCounts: { unknown: 1 } }), ID, NOW)).toBe(true);
  });

  it.each<[string, ProfileUsageStats]>([
    ["no pause", {}],
    ["a pause that is over", { cooldownUntil: NOW - 1 }],
    ["a usage limit", { cooldownUntil: LATER, usageCooldownUntil: LATER }],
    ["a refused rate", { cooldownUntil: LATER, failureCounts: { rate_limit: 1 } }],
    ["a time the provider named", { cooldownUntil: LATER, nextProbeAt: LATER }],
    ["a billing hold", { cooldownUntil: LATER, disabledUntil: LATER }],
  ])("is false for %s", (_name, stats) => {
    expect(isPausedByArcAlone(store(stats), ID, NOW)).toBe(false);
  });
});

describe("asksHeldAccountAtRest", () => {
  const paused = store({ cooldownUntil: LATER });
  const asks = (over: {
    held?: Parameters<typeof asksHeldAccountAtRest>[0];
    store?: AuthProfileStore;
    down?: boolean;
  }) =>
    asksHeldAccountAtRest("held" in over ? over.held : { profileId: ID, evenPausedByArc: true }, {
      store: over.store ?? paused,
      modelId: "gpt-6.2-astra",
      now: NOW,
      unreachable: () => over.down === true,
    });

  it("asks a paused account only for a turn held to it with that word", () => {
    expect(asks({})).toBe(true);
    expect(asks({ held: { profileId: ID } })).toBe(false);
    expect(asks({ held: undefined })).toBe(false);
  });

  it("asks behind a router that couldn't be reached", () => {
    expect(asks({ store: store({}), down: true })).toBe(true);
    expect(asks({ store: store({}) })).toBe(false);
  });

  it("leaves an account at a limit alone, for the model or as a whole", () => {
    const onModel = { cooldownUntil: LATER, modelCooldowns: { "gpt-6.2-astra": { until: LATER, reason: "limit" } } };
    expect(asks({ store: store(onModel) })).toBe(false);
    expect(asks({ store: store({ cooldownUntil: LATER, usageCooldownUntil: LATER }), down: true })).toBe(false);
  });
});

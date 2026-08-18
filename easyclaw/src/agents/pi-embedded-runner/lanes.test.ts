import { describe, expect, it } from "vitest";
import { CommandLane } from "../../process/lanes.js";
import { resolveGlobalLane, resolveSessionLane, turnClassForGlobalLane } from "./lanes.js";

describe("resolveGlobalLane", () => {
  it("keeps cron's inner work off the cron lane", () => {
    // Pre-existing deadlock guard: a cron job holds the cron lane slot while
    // it dispatches inner work, so that inner work must not queue behind it.
    expect(resolveGlobalLane(CommandLane.Cron)).toBe(CommandLane.Nested);
  });

  it("defaults to main and passes other lanes through", () => {
    expect(resolveGlobalLane(undefined)).toBe(CommandLane.Main);
    expect(resolveGlobalLane("  ")).toBe(CommandLane.Main);
    expect(resolveGlobalLane(CommandLane.Subagent)).toBe(CommandLane.Subagent);
  });
});

// #223 contract. These mappings decide which work can be capped and paused,
// and getting one wrong strands orchestration rather than merely slowing it:
// a nested lane counted against the budget self-deadlocks a parent waiting on
// its own inner operation, and a completion announce classed as background
// would stop flowing the moment an operator paused the queue, leaving
// coordinators waiting for children that had already finished.
describe("turnClassForGlobalLane (#223)", () => {
  it("treats main-lane work as interactive, so it is never paused", () => {
    // Operator chat turns AND subagent completion announces both land here:
    // announces call the agent method with no lane, which resolves to main.
    expect(turnClassForGlobalLane(resolveGlobalLane(undefined))).toBe("interactive");
    expect(turnClassForGlobalLane(CommandLane.Main)).toBe("interactive");
  });

  it("treats spawned and scheduled work as background, so it can be paused", () => {
    expect(turnClassForGlobalLane(CommandLane.Subagent)).toBe("background");
    expect(turnClassForGlobalLane(CommandLane.Engram)).toBe("background");
    expect(turnClassForGlobalLane(CommandLane.Cron)).toBe("background");
  });

  it("exempts the nested lane and any dynamic lane", () => {
    // The nested lane runs inner operations of a turn that already holds a
    // slot; counting it against the budget would let a parent starve itself.
    expect(turnClassForGlobalLane(CommandLane.Nested)).toBeNull();
    expect(turnClassForGlobalLane("session:agent:main:aa:abc")).toBeNull();
    expect(turnClassForGlobalLane("auth-probe:whatsapp")).toBeNull();
  });

  it("a cron job's own turn is exempt while its spawned children are not", () => {
    // Composed guarantee: cron cannot deadlock against its own children, and
    // a cron fan-out is still bounded by the budget.
    expect(turnClassForGlobalLane(resolveGlobalLane(CommandLane.Cron))).toBeNull();
    expect(turnClassForGlobalLane(CommandLane.Subagent)).toBe("background");
  });
});

describe("resolveSessionLane", () => {
  it("namespaces a session lane exactly once", () => {
    expect(resolveSessionLane("agent:main:aa:x")).toBe("session:agent:main:aa:x");
    expect(resolveSessionLane("session:agent:main:aa:x")).toBe("session:agent:main:aa:x");
  });
});

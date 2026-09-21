import { describe, expect, it } from "vitest";
import { CommandLane } from "../../process/lanes.js";
import { resolveGlobalLane, resolveSessionLane, turnClassForGlobalLane, turnClassForRun } from "./lanes.js";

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
    expect(resolveGlobalLane(CommandLane.Open)).toBe(CommandLane.Open);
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

  it("treats a public link's visitors as background, so the reserved interactive slots stay the operator's", () => {
    // An exempt (null) visitor lane would run outside the budget altogether,
    // and an interactive one would let strangers spend the operator's reserve.
    expect(turnClassForGlobalLane(CommandLane.Open)).toBe("background");
    expect(turnClassForRun(CommandLane.Open, resolveGlobalLane(CommandLane.Open))).toBe("background");
  });

  it("exempts the nested lane and any dynamic lane", () => {
    // The nested lane runs inner operations of a turn that already holds a
    // slot; counting it against the budget would let a parent starve itself.
    expect(turnClassForGlobalLane(CommandLane.Nested)).toBeNull();
    expect(turnClassForGlobalLane("session:agent:main:aa:abc")).toBeNull();
    expect(turnClassForGlobalLane("auth-probe:whatsapp")).toBeNull();
  });

  it("classifying by the resolved lane alone would exempt every cron turn", () => {
    // Documented trap, not a feature: resolveGlobalLane rewrites cron to
    // nested, so the run-level classifier below must use the REQUESTED lane.
    expect(turnClassForGlobalLane(resolveGlobalLane(CommandLane.Cron))).toBeNull();
  });
});

describe("turnClassForRun (#223)", () => {
  it("counts a cron turn as background even though it executes in the nested lane", () => {
    expect(turnClassForRun(CommandLane.Cron, resolveGlobalLane(CommandLane.Cron))).toBe("background");
  });

  it("keeps a cron turn's own inner operations exempt", () => {
    // Inner dispatches arrive as nested requests; counting them would let a
    // turn that holds a slot starve its own awaited inner operation.
    expect(turnClassForRun(CommandLane.Nested, CommandLane.Nested)).toBeNull();
    expect(turnClassForRun(undefined, CommandLane.Nested)).toBeNull();
  });

  it("defers to the resolved lane for everything that is not cron", () => {
    expect(turnClassForRun(undefined, CommandLane.Main)).toBe("interactive");
    expect(turnClassForRun(CommandLane.Subagent, CommandLane.Subagent)).toBe("background");
    expect(turnClassForRun("auth-probe:x", "auth-probe:x")).toBeNull();
  });
});

describe("resolveSessionLane", () => {
  it("namespaces a session lane exactly once", () => {
    expect(resolveSessionLane("agent:main:aa:x")).toBe("session:agent:main:aa:x");
    expect(resolveSessionLane("session:agent:main:aa:x")).toBe("session:agent:main:aa:x");
  });
});

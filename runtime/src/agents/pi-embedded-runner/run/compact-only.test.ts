import { describe, expect, it } from "vitest";
import { decideCompactOnlyCall, decideCompactOnlyRoute } from "./compact-only.js";

/**
 * A run that only compacts makes its call only where a turn's would be made,
 * and, held to its route, never on another model or account
 * (private-repo/1p/plans/session-compaction-strategies/sections/06-idle.md#the-route-it-compacts-on).
 */

describe("whether a run that only compacts makes the call", () => {
  it("makes it on a session Player One compacts, shown its whole history", () => {
    expect(decideCompactOnlyCall({ managed: true, historyLimited: false, sidekickEntriesHidden: false })).toEqual({
      call: true,
    });
  });

  it("does not where the compaction is not Player One's to make", () => {
    expect(decideCompactOnlyCall({ managed: false, historyLimited: false, sidekickEntriesHidden: false })).toEqual({
      call: false,
      reason: "unavailable",
    });
  });

  it("does not where the run is shown less than the whole history", () => {
    for (const shown of [
      { historyLimited: true, sidekickEntriesHidden: false },
      { historyLimited: false, sidekickEntriesHidden: true },
    ]) {
      expect(decideCompactOnlyCall({ managed: true, ...shown })).toEqual({ call: false, reason: "history_limited" });
    }
  });
});

describe("the route a run that only compacts runs on", () => {
  const asked = { provider: "anthropic", model: "claude-test", authProfileId: "anthropic:work" };

  it("goes on when the run resolved the route it was asked for", () => {
    expect(
      decideCompactOnlyRoute({ onlyRoute: true, asked, resolved: asked, engineOwnsCompaction: false }),
    ).toBeUndefined();
  });

  it("refuses, held to its route, when a hook moved the model", () => {
    expect(
      decideCompactOnlyRoute({
        onlyRoute: true,
        asked,
        resolved: { ...asked, model: "claude-other" },
        engineOwnsCompaction: false,
      }),
    ).toEqual({ compacted: false, reason: "route_unavailable", detail: "model_moved" });
  });

  it("refuses, held to its route, when the account asked for yielded to another", () => {
    expect(
      decideCompactOnlyRoute({
        onlyRoute: true,
        asked,
        resolved: { ...asked, authProfileId: "anthropic:home" },
        engineOwnsCompaction: false,
      }),
    ).toEqual({ compacted: false, reason: "route_unavailable", detail: "account_unavailable" });
  });

  it("refuses, held to its route, when no account was asked for but the run chose one", () => {
    const { authProfileId: _none, ...unknown } = asked;
    expect(
      decideCompactOnlyRoute({ onlyRoute: true, asked: unknown, resolved: asked, engineOwnsCompaction: false }),
    ).toEqual({ compacted: false, reason: "route_unavailable", detail: "account_unknown" });
  });

  it("goes on, held to its route, on a route with no accounts at all", () => {
    const { authProfileId: _none, ...keyed } = asked;
    expect(
      decideCompactOnlyRoute({ onlyRoute: true, asked: keyed, resolved: keyed, engineOwnsCompaction: false }),
    ).toBeUndefined();
  });

  it("goes on with another account of the same model when not held to its route", () => {
    expect(
      decideCompactOnlyRoute({
        onlyRoute: false,
        asked,
        resolved: { ...asked, authProfileId: "anthropic:home" },
        engineOwnsCompaction: false,
      }),
    ).toBeUndefined();
  });

  it("refuses where an engine makes its own summary", () => {
    expect(decideCompactOnlyRoute({ onlyRoute: false, asked, resolved: asked, engineOwnsCompaction: true })).toEqual({
      compacted: false,
      reason: "unavailable",
      detail: "engine_owns_compaction",
    });
  });
});

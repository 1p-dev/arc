/** @vitest-environment jsdom */

/**
 * The cooldown map must not empty itself while it refetches.
 *
 * Operator, on a bare-metal host: refreshing a COOLING Claude account flashed a red "usage
 * limit reached" label for a frame, on a row whose "Cooling 22h 24m" tag stayed
 * put. That label is suppressed while a cooldown row covers the same rate limit
 * -- and the suppression was not missing. It was being fed a momentary lie:
 * the usage-refresh subscriber cleared the map before refetching, so for one
 * frame every consumer was told this account has no cooldown, which is an
 * answer nobody measured and one that was never true.
 *
 * Tested at the hook rather than through the row. A render test would have to
 * race the frame that is the bug; this asserts the thing that caused it.
 */

import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: {} as Record<string, unknown>,
  /** Resolve manually, so the window between clear and refetch stays open. */
  pending: null as ((value: unknown) => void) | null,
  refreshSubscribers: [] as Array<() => void>,
  loadCalls: 0,
}));

vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  loadProviderCooldowns: vi.fn(() => {
    state.loadCalls += 1;
    return new Promise((resolve) => {
      state.pending = resolve as (value: unknown) => void;
    });
  }),
  subscribeProviderUsageRefresh: (fn: () => void) => {
    state.refreshSubscribers.push(fn);
    return () => {
      state.refreshSubscribers = state.refreshSubscribers.filter((s) => s !== fn);
    };
  },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ status: "connected", request: vi.fn(), on: () => () => {} }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

import { useProviderCooldownState } from "@/gateway/jobsApi";

// The loader returns a LIST; the hook indexes it. Resolving with the indexed
// shape silently produced an empty map and a test that failed for the wrong
// reason -- worth the note, because a mock that returns the wrong shape fails
// like a broken feature.
const ROW = {
  profileId: "anthropic:default",
  provider: "anthropic",
  label: "default",
  reason: "rate-limit",
  until: Date.now() + 22 * 3_600_000,
};
const COOLING_LIST = [ROW];

let seen: Record<string, unknown> = {};

function Probe() {
  seen = useProviderCooldownState().data;
  return null;
}

beforeEach(() => {
  state.rows = {};
  state.pending = null;
  state.refreshSubscribers = [];
  state.loadCalls = 0;
  seen = {};
});
afterEach(() => vi.clearAllMocks());

describe("cooldowns across a credential refresh", () => {
  it("keeps the known cooldown while the refetch is in flight", async () => {
    render(<Probe />);

    // First load settles: the account is cooling.
    await act(async () => {
      state.pending?.(COOLING_LIST);
    });
    expect(Object.keys(seen)).toEqual(["anthropic:default"]);

    const callsBeforeRefresh = state.loadCalls;

    // The operator presses Refresh: every usage consumer is invalidated.
    await act(async () => {
      state.refreshSubscribers.forEach((fn) => fn());
    });

    // THE ASSERTION. Mid-flight, the account is still cooling -- because it is.
    // Emptying here is what put a suppressed usage-limit label on screen for a
    // frame.
    expect(Object.keys(seen)).toEqual(["anthropic:default"]);
    expect(seen["anthropic:default"]).toMatchObject({ profileId: "anthropic:default" });
    // ...and it really did go and refetch, so this is not passing because
    // nothing happened.
    expect(state.loadCalls).toBe(callsBeforeRefresh + 1);
  });

  it("replaces the map wholesale once the refetch lands", async () => {
    render(<Probe />);
    await act(async () => state.pending?.(COOLING_LIST));

    await act(async () => {
      state.refreshSubscribers.forEach((fn) => fn());
    });
    // The cooldown cleared server-side while we were refreshing.
    await act(async () => state.pending?.([]));

    expect(seen).toEqual({});
  });
});

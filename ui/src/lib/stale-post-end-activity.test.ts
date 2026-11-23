import { describe, expect, it } from "vitest";
import { isStalePostEndActivity, STALE_POST_END_ACTIVITY_MS } from "@/lib/stale-post-end-activity";

const ended = { isRunning: false, runClearedAt: 10_000, now: 11_250 };

describe("isStalePostEndActivity", () => {
  it("reads a running snapshot just after the run ended as the ended run", () => {
    expect(isStalePostEndActivity({ active: true, state: "running" }, ended)).toBe(true);
  });

  it("keeps a queued turn and a tool continuation, which are the next turn", () => {
    expect(isStalePostEndActivity({ active: true, state: "queued" }, ended)).toBe(false);
    expect(isStalePostEndActivity({ active: true, state: "tool_continuation" }, ended)).toBe(false);
  });

  it("adopts an active run once the window has passed", () => {
    const later = { ...ended, now: ended.runClearedAt + STALE_POST_END_ACTIVITY_MS };
    expect(isStalePostEndActivity({ active: true, state: "running" }, later)).toBe(false);
  });

  it("never suppresses while a run is tracked, or an inactive reading", () => {
    expect(isStalePostEndActivity({ active: true, state: "running" }, { ...ended, isRunning: true })).toBe(false);
    expect(isStalePostEndActivity({ active: false, state: "idle" }, ended)).toBe(false);
  });

  it("does not suppress when no run has ended yet or the clock is unusable", () => {
    expect(isStalePostEndActivity({ active: true, state: "running" }, { ...ended, runClearedAt: 0, now: 1_000_000 }))
      .toBe(false);
    expect(isStalePostEndActivity({ active: true, state: "running" }, { ...ended, now: Number.NaN })).toBe(false);
    expect(isStalePostEndActivity({ active: true, state: "running" }, { ...ended, now: ended.runClearedAt - 1 }))
      .toBe(false);
  });
});

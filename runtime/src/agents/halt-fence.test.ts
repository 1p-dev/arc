import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fencedSessions,
  fenceSessionForHalt,
  HALT_FENCE_TTL_MS,
  liftHaltFence,
  onHaltFenceLifted,
} from "./halt-fence.js";

afterEach(() => {
  for (const key of fencedSessions()) {
    liftHaltFence(key);
  }
});

describe("the fence a stop puts up while it cuts a session's turn", () => {
  it("holds the session, by its lower-cased key, until its halt lifts it", () => {
    fenceSessionForHalt("agent:main:subagent:Worker", 1_000);

    expect(fencedSessions(1_001)).toEqual(["agent:main:subagent:worker"]);
    liftHaltFence("AGENT:main:subagent:worker");
    expect(fencedSessions(1_001)).toEqual([]);
  });

  it("lets go of a session on its own once a stop that halted nothing has had its time", () => {
    fenceSessionForHalt("agent:main:subagent:worker", 1_000);

    expect(fencedSessions(1_000 + HALT_FENCE_TTL_MS - 1)).toEqual(["agent:main:subagent:worker"]);
    expect(fencedSessions(1_000 + HALT_FENCE_TTL_MS)).toEqual([]);
    expect(fencedSessions(1_001)).toEqual([]);
  });

  it("fences each session apart, and lifting one leaves the others", () => {
    fenceSessionForHalt("agent:main:subagent:a", 1_000);
    fenceSessionForHalt("agent:main:subagent:b", 1_000);
    liftHaltFence("agent:main:subagent:a");

    expect(fencedSessions(1_001)).toEqual(["agent:main:subagent:b"]);
  });

  // Two stops can overlap on one session: the first halt's end must not open the session to the second's kill.
  it("a halt lifts only the fences set before it began, not another stop's, put up since", () => {
    fenceSessionForHalt("agent:main:subagent:worker", 2_000);

    liftHaltFence("agent:main:subagent:worker", 1_999);
    expect(fencedSessions(2_001)).toEqual(["agent:main:subagent:worker"]);
    liftHaltFence("agent:main:subagent:worker", 2_000);
    expect(fencedSessions(2_001)).toEqual([]);
  });

  it("tells whoever listens when a fence is lifted, and not when there was none to lift", () => {
    const told = vi.fn();
    const stop = onHaltFenceLifted(told);
    fenceSessionForHalt("agent:main:subagent:worker", 1_000);

    liftHaltFence("agent:main:subagent:worker");
    liftHaltFence("agent:main:subagent:worker");
    stop();
    fenceSessionForHalt("agent:main:subagent:worker", 1_000);
    liftHaltFence("agent:main:subagent:worker");

    expect(told).toHaveBeenCalledTimes(1);
  });
});

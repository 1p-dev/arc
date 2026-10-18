import { afterEach, describe, expect, it, vi } from "vitest";
import { createSubscribedSessionHarness } from "../pi-embedded-subscribe.e2e-harness.js";
import { onEmbeddedRunSteerabilityChange, signalEmbeddedRunSteerabilityChange } from "./run-steerability-signal.js";
import {
  __testing,
  clearActiveEmbeddedRun,
  type EmbeddedPiQueueHandle,
  isEmbeddedPiRunActive,
  setActiveEmbeddedRun,
} from "./runs.js";

/**
 * The runner tells the armed-steer queue when a run may have become steerable,
 * so the queue need not poll every 50 ms to find out (steering-armed.ts). These
 * pin the four places that say so: a run registered, a run cleared, pi's
 * `agent_start` and a compaction ending.
 */

const SESSION_ID = "session-steerability";

function idleHandle(): EmbeddedPiQueueHandle {
  return {
    queueMessage: async () => {},
    steerCustom: (message) => ({ ...message }),
    isStreaming: () => false,
    isCompacting: () => false,
    abort: () => {},
  };
}

const unsubscribers: Array<() => void> = [];

function listen(listener: (sessionId: string) => void = () => {}) {
  const spy = vi.fn(listener);
  unsubscribers.push(onEmbeddedRunSteerabilityChange(spy));
  return spy;
}

afterEach(() => {
  for (const stop of unsubscribers.splice(0)) {
    stop();
  }
  __testing.resetActiveEmbeddedRuns();
});

describe("run steerability signals", () => {
  it("fires when a run is registered and when it is cleared, after the registry has changed", () => {
    const seenActive: boolean[] = [];
    const listener = listen((sessionId) => {
      seenActive.push(isEmbeddedPiRunActive(sessionId));
    });
    const handle = idleHandle();

    setActiveEmbeddedRun(SESSION_ID, handle, "agent:general:main", "general");
    clearActiveEmbeddedRun(SESSION_ID, handle, "agent:general:main");

    expect(listener.mock.calls).toEqual([[SESSION_ID], [SESSION_ID]]);
    // A listener re-reads the run, so it must see the registry as it now is.
    expect(seenActive).toEqual([true, false]);
  });

  it("fires on pi's agent_start and on a compaction ending, with the run's session id", () => {
    const listener = listen();
    const { emit } = createSubscribedSessionHarness({ runId: "run-steerability", sessionId: SESSION_ID });

    emit({ type: "agent_start" });
    expect(listener.mock.calls).toEqual([[SESSION_ID]]);

    emit({ type: "auto_compaction_start" });
    emit({ type: "auto_compaction_end", willRetry: false });
    expect(listener.mock.calls).toEqual([[SESSION_ID], [SESSION_ID]]);
  });

  it("keeps telling the other listeners when one throws", () => {
    listen(() => {
      throw new Error("listener broke");
    });
    const second = listen();

    signalEmbeddedRunSteerabilityChange(SESSION_ID);

    expect(second).toHaveBeenCalledWith(SESSION_ID);
  });
});

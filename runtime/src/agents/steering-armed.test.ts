import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetPeriodicTasksForTest, takePeriodicTasksSinceLastRead } from "../infra/periodic-tasks.js";
import { signalEmbeddedRunSteerabilityChange } from "./pi-embedded-runner/run-steerability-signal.js";
import {
  __testingArmedSteers,
  ARMED_STEER_MAX_WAIT_MS,
  ARMED_STEER_SWEEP_MS,
  ARMED_STEER_SWEEP_TASK,
  armSteerForNextRun,
  cancelArmedSteer,
} from "./steering-armed.js";

/**
 * The armed-steer registry on its own: ordering, the two ways an entry leaves
 * without being delivered, and the guarantee that an entry is pushed once.
 *
 * The scheduler is deliberately ignorant of runs and lanes -- it only calls the
 * `push` and `laneBusy` closures the steering handler supplies -- so these
 * cases need no pi run and no command queue.
 */

function entry(
  overrides: Partial<Parameters<typeof armSteerForNextRun>[0]> & { steerId: string; sessionId: string },
): Parameters<typeof armSteerForNextRun>[0] {
  return {
    push: () => false,
    laneBusy: () => true,
    armedAt: 0,
    ...overrides,
  };
}

afterEach(() => {
  __testingArmedSteers.reset();
  vi.useRealTimers();
});

describe("armed mid-turn steers", () => {
  it("pushes an armed steer as soon as a run takes it, exactly once", () => {
    let accepting = false;
    const push = vi.fn(() => accepting);
    armSteerForNextRun(entry({ steerId: "s1", sessionId: "session-a", push }));

    __testingArmedSteers.sweep(1);
    expect(push).toHaveBeenCalledTimes(1);
    expect(__testingArmedSteers.size()).toBe(1);

    accepting = true;
    __testingArmedSteers.sweep(2);
    expect(push).toHaveBeenCalledTimes(2);
    expect(__testingArmedSteers.size()).toBe(0);

    // Nothing left to push: a later sweep cannot deliver it a second time.
    __testingArmedSteers.sweep(3);
    expect(push).toHaveBeenCalledTimes(2);
  });

  it("keeps arrival order on one session and never lets a later steer overtake", () => {
    const pushed: string[] = [];
    let accepting = false;
    for (const steerId of ["first", "second", "third"]) {
      armSteerForNextRun(
        entry({
          steerId,
          sessionId: "session-a",
          push: () => {
            if (!accepting) {
              return false;
            }
            pushed.push(steerId);
            return true;
          },
        }),
      );
    }

    // Refused: the head holds the session's place, so nothing behind it is tried.
    __testingArmedSteers.sweep(1);
    expect(pushed).toEqual([]);

    accepting = true;
    __testingArmedSteers.sweep(2);
    expect(pushed).toEqual(["first", "second", "third"]);
  });

  it("expires an entry when the session's lane goes quiet, so the caller takes its own turn", () => {
    const onExpired = vi.fn();
    let busy = true;
    armSteerForNextRun(entry({ steerId: "s1", sessionId: "session-a", laneBusy: () => busy, onExpired }));

    __testingArmedSteers.sweep(1);
    expect(onExpired).not.toHaveBeenCalled();

    busy = false;
    __testingArmedSteers.sweep(2);
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(__testingArmedSteers.size()).toBe(0);
  });

  it("expires an entry on a lane that stays busy but never yields a steerable run", () => {
    const onExpired = vi.fn();
    armSteerForNextRun(entry({ steerId: "s1", sessionId: "session-a", onExpired, armedAt: 1_000 }));

    __testingArmedSteers.sweep(1_000 + ARMED_STEER_MAX_WAIT_MS - 1);
    expect(onExpired).not.toHaveBeenCalled();

    __testingArmedSteers.sweep(1_000 + ARMED_STEER_MAX_WAIT_MS);
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it("cancels without expiring, because a cancelled delivery must not start a turn either", () => {
    const onExpired = vi.fn();
    const push = vi.fn(() => true);
    armSteerForNextRun(entry({ steerId: "s1", sessionId: "session-a", push, onExpired }));

    expect(cancelArmedSteer("s1")).toBe(true);
    expect(cancelArmedSteer("s1")).toBe(false);
    expect(onExpired).not.toHaveBeenCalled();

    __testingArmedSteers.sweep(1);
    expect(push).not.toHaveBeenCalled();
  });

  it("holds each session's queue separately", () => {
    const pushed: string[] = [];
    armSteerForNextRun(
      entry({
        steerId: "a1",
        sessionId: "session-a",
        push: () => false,
      }),
    );
    armSteerForNextRun(
      entry({
        steerId: "b1",
        sessionId: "session-b",
        push: () => {
          pushed.push("b1");
          return true;
        },
      }),
    );

    // Session A is stuck; session B is not held up by it.
    __testingArmedSteers.sweep(1);
    expect(pushed).toEqual(["b1"]);
    expect(__testingArmedSteers.size()).toBe(1);
  });

  it("runs a sweeper only while something is armed", () => {
    expect(__testingArmedSteers.hasSweeper()).toBe(false);
    armSteerForNextRun(entry({ steerId: "s1", sessionId: "session-a", push: () => true }));
    expect(__testingArmedSteers.hasSweeper()).toBe(true);
    __testingArmedSteers.sweep(1);
    expect(__testingArmedSteers.hasSweeper()).toBe(false);
  });

  it("expires an entry whose push throws rather than retrying it forever", () => {
    const onExpired = vi.fn();
    armSteerForNextRun(
      entry({
        steerId: "s1",
        sessionId: "session-a",
        push: () => {
          throw new Error("run went away");
        },
        onExpired,
      }),
    );
    __testingArmedSteers.sweep(1);
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(__testingArmedSteers.size()).toBe(0);
  });
});

/**
 * When the queue looks. Until 2026-10-18 it re-offered every armed steer every
 * 50 ms for up to 120 s, and a session on mai whose run sat registered but not
 * streaming re-offered for minutes on end. The run now signals when it may
 * have become steerable, and the poll between signals backs off; neither may
 * cost a delivery, a lane-quiet fallback or the 120 s expiry.
 */
describe("armed steer sweeping", () => {
  function armWaiting(overrides: Partial<Parameters<typeof armSteerForNextRun>[0]> = {}) {
    const push = vi.fn(() => false);
    armSteerForNextRun(entry({ steerId: "s1", sessionId: "session-a", push, armedAt: Date.now(), ...overrides }));
    return push;
  }

  it("backs off while a steer waits instead of offering it every 50 ms", () => {
    vi.useFakeTimers();
    const push = armWaiting();

    vi.advanceTimersByTime(10_000);

    // A flat 50 ms poll offers it 200 times in ten seconds. Doubling from 50 ms
    // to the 1 s ceiling offers it 14 times.
    expect(push.mock.calls.length).toBeLessThanOrEqual(15);
    expect(push.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(__testingArmedSteers.size()).toBe(1);
  });

  it("offers the steer at once when its session's run signals, however far the poll has backed off", () => {
    vi.useFakeTimers();
    let accepting = false;
    const push = vi.fn(() => accepting);
    armWaiting({ push });
    vi.advanceTimersByTime(5_000);
    const offersBefore = push.mock.calls.length;

    accepting = true;
    // Another session's run says nothing about this one.
    signalEmbeddedRunSteerabilityChange("session-b");
    vi.advanceTimersByTime(1);
    expect(push.mock.calls.length).toBe(offersBefore);

    signalEmbeddedRunSteerabilityChange("session-a");
    vi.advanceTimersByTime(1);
    expect(push.mock.calls.length).toBe(offersBefore + 1);
    expect(__testingArmedSteers.size()).toBe(0);
    expect(__testingArmedSteers.hasSweeper()).toBe(false);
  });

  it("restarts the poll on a signal, so a lane that goes quiet just after its run ends is seen quickly", () => {
    vi.useFakeTimers();
    const onExpired = vi.fn();
    let busy = true;
    armWaiting({ laneBusy: () => busy, onExpired });
    vi.advanceTimersByTime(10_000);

    // The run is cleared while its lane task is still finishing.
    signalEmbeddedRunSteerabilityChange("session-a");
    vi.advanceTimersByTime(1);
    expect(onExpired).not.toHaveBeenCalled();
    busy = false;

    vi.advanceTimersByTime(ARMED_STEER_SWEEP_MS);
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it("expires at exactly ARMED_STEER_MAX_WAIT_MS although the poll has backed off", () => {
    vi.useFakeTimers();
    const onExpired = vi.fn();
    armWaiting({ onExpired });

    vi.advanceTimersByTime(ARMED_STEER_MAX_WAIT_MS - 1);
    expect(onExpired).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(__testingArmedSteers.hasSweeper()).toBe(false);
  });

  it("runs each poll as a named periodic task, so a blocked loop names it", () => {
    vi.useFakeTimers();
    __resetPeriodicTasksForTest();
    armWaiting();

    vi.advanceTimersByTime(ARMED_STEER_SWEEP_MS);

    expect(takePeriodicTasksSinceLastRead()).toContain(ARMED_STEER_SWEEP_TASK);
  });

  it("stops listening for run signals once nothing is armed", () => {
    vi.useFakeTimers();
    const push = armWaiting();
    expect(cancelArmedSteer("s1")).toBe(true);
    const offers = push.mock.calls.length;

    signalEmbeddedRunSteerabilityChange("session-a");
    vi.advanceTimersByTime(ARMED_STEER_SWEEP_MS * 4);

    expect(push.mock.calls.length).toBe(offers);
    expect(__testingArmedSteers.hasSweeper()).toBe(false);
  });

  it("keeps the head entry in front when its max_wait expiry re-arms it synchronously", () => {
    const pushed: string[] = [];
    let accepting = false;
    const secondPush = vi.fn(() => {
      if (!accepting) {
        return false;
      }
      pushed.push("second");
      return true;
    });
    const armFirst = (armedAt: number): void => {
      armSteerForNextRun(
        entry({
          steerId: "first",
          sessionId: "session-a",
          armedAt,
          push: () => {
            if (!accepting) {
              return false;
            }
            pushed.push("first");
            return true;
          },
          onExpired: () => armFirst(armedAt + ARMED_STEER_MAX_WAIT_MS),
        }),
      );
    };
    armFirst(0);
    armSteerForNextRun(entry({ steerId: "second", sessionId: "session-a", armedAt: 10_000, push: secondPush }));

    __testingArmedSteers.sweep(ARMED_STEER_MAX_WAIT_MS);
    expect(pushed).toEqual([]);
    expect(secondPush).not.toHaveBeenCalled();

    accepting = true;
    __testingArmedSteers.sweep(ARMED_STEER_MAX_WAIT_MS + 1);
    expect(pushed).toEqual(["first", "second"]);
  });
});

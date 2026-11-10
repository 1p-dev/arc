import { describe, expect, it } from "vitest";
import {
  deriveGatewaySessionLifecycleSnapshot,
  derivePersistedSessionLifecyclePatch,
} from "./session-lifecycle-state.js";

describe("session lifecycle state", () => {
  it("reactivates completed sessions on lifecycle start", () => {
    expect(
      deriveGatewaySessionLifecycleSnapshot({
        session: {
          updatedAt: 500,
          status: "done",
          startedAt: 100,
          endedAt: 400,
          runtimeMs: 300,
          abortedLastRun: true,
        },
        event: {
          ts: 1_000,
          data: {
            phase: "start",
            startedAt: 900,
          },
        },
      }),
    ).toEqual({
      updatedAt: 900,
      status: "running",
      startedAt: 900,
      endedAt: undefined,
      runtimeMs: undefined,
      abortedLastRun: false,
    });
  });

  it("marks completed lifecycle end events as done with terminal timing", () => {
    expect(
      deriveGatewaySessionLifecycleSnapshot({
        session: {
          updatedAt: 1_000,
          status: "running",
          startedAt: 1_200,
        },
        event: {
          ts: 2_000,
          data: {
            phase: "end",
            startedAt: 1_200,
            endedAt: 1_900,
          },
        },
      }),
    ).toEqual({
      updatedAt: 1_900,
      status: "done",
      startedAt: 1_200,
      endedAt: 1_900,
      runtimeMs: 700,
      abortedLastRun: false,
    });
  });

  it("maps aborted stop reasons to killed", () => {
    expect(
      derivePersistedSessionLifecyclePatch({
        entry: {
          updatedAt: 1_000,
          startedAt: 1_100,
        },
        event: {
          ts: 2_000,
          data: {
            phase: "end",
            endedAt: 1_800,
            stopReason: "aborted",
          },
        },
      }),
    ).toEqual({
      updatedAt: 1_800,
      status: "killed",
      startedAt: 1_100,
      endedAt: 1_800,
      runtimeMs: 700,
      abortedLastRun: true,
    });
  });

  it("maps aborted lifecycle end events without stopReason to timeout", () => {
    expect(
      derivePersistedSessionLifecyclePatch({
        entry: {
          updatedAt: 1_000,
          startedAt: 1_050,
        },
        event: {
          ts: 2_000,
          data: {
            phase: "end",
            endedAt: 1_550,
            aborted: true,
          },
        },
      }),
    ).toEqual({
      updatedAt: 1_550,
      status: "timeout",
      startedAt: 1_050,
      endedAt: 1_550,
      runtimeMs: 500,
      abortedLastRun: false,
    });
  });

  // A run its manager stopped ends `aborted: true` with the model's own stop
  // reason, `toolUse` when it was stopped in the middle of a tool. That read as
  // "timeout" with abortedLastRun false, overwriting the kill's own write, so
  // the tree showed a stalled worker and its manager replaced it (arc run 1 on
  // mai, 2026-11-10). The stop's reason is on the frame and decides.
  it.each(["toolUse", "aborted", undefined])(
    "maps a manager's stop to killed, whatever the model's stop reason (%s)",
    (stopReason) => {
      expect(
        derivePersistedSessionLifecyclePatch({
          entry: { updatedAt: 1_000, startedAt: 1_050 },
          event: {
            ts: 2_000,
            data: { phase: "end", endedAt: 1_550, aborted: true, abortReason: "manager_stop", stopReason },
          },
        }),
      ).toMatchObject({ status: "killed", abortedLastRun: true });
    },
  );

  // The operator's Stop is not changed here.
  it("leaves an operator's stop in the middle of a tool as it was", () => {
    expect(
      derivePersistedSessionLifecyclePatch({
        entry: { updatedAt: 1_000, startedAt: 1_050 },
        event: {
          ts: 2_000,
          data: { phase: "end", endedAt: 1_550, aborted: true, abortReason: "user_stop", stopReason: "toolUse" },
        },
      }),
    ).toMatchObject({ status: "timeout", abortedLastRun: false });
  });

  // Arc lane F: a halt is recorded beside the status, and only its own
  // manager's message lifts it, by starting the session's next turn.
  describe("a halt on the row", () => {
    const MANAGER = "agent:main:subagent:a2a-lead";
    const halted = {
      updatedAt: 1_000,
      status: "done" as const,
      haltedAt: 900,
      haltedBy: "agent:main:main",
      spawnedBy: MANAGER,
    };
    const start = { ts: 2_000, data: { phase: "start", startedAt: 2_000 } };

    it("is lifted when a message from the session's own manager starts its turn", () => {
      expect(derivePersistedSessionLifecyclePatch({ entry: halted, event: start, turnFrom: MANAGER })).toMatchObject({
        status: "running",
        haltedAt: undefined,
        haltedBy: undefined,
      });
      const patch = derivePersistedSessionLifecyclePatch({ entry: halted, event: start, turnFrom: MANAGER });
      expect(Object.hasOwn(patch, "haltedAt")).toBe(true);
    });

    // A manager that halted its own branch is its direct children's own
    // manager too: its later message to them is their resume.
    it("is lifted when the stopper is the session's own manager and its message starts the turn", () => {
      const patch = derivePersistedSessionLifecyclePatch({
        entry: { ...halted, haltedBy: MANAGER },
        event: start,
        turnFrom: MANAGER,
      });
      expect(Object.hasOwn(patch, "haltedAt")).toBe(true);
      expect(patch.haltedAt).toBeUndefined();
      expect(patch.haltedBy).toBeUndefined();
    });

    it.each([
      ["a timer or callback, with no sender", undefined],
      ["the stopper above, not its own manager", "agent:main:main"],
      ["another session", "agent:main:subagent:a2a-sibling"],
    ])("stays when %s starts its turn", (_who, turnFrom) => {
      const patch = derivePersistedSessionLifecyclePatch({ entry: halted, event: start, turnFrom });
      expect(Object.hasOwn(patch, "haltedAt")).toBe(false);
      expect(Object.hasOwn(patch, "haltedBy")).toBe(false);
    });

    it("is never written by a run's end, the operator's Stop included", () => {
      const patch = derivePersistedSessionLifecyclePatch({
        entry: { updatedAt: 1_000, startedAt: 1_050 },
        event: { ts: 2_000, data: { phase: "end", endedAt: 1_550, aborted: true, abortReason: "user_stop" } },
      });
      expect(Object.hasOwn(patch, "haltedAt")).toBe(false);
      expect(Object.hasOwn(patch, "haltedBy")).toBe(false);
    });
  });
});

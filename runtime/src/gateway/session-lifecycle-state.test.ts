import { describe, expect, it } from "vitest";
import {
  deriveGatewaySessionLifecycleSnapshot,
  derivePersistedSessionLifecyclePatch,
  liftsHalt,
  resolveRunStarter,
  resolveTurnSenderSession,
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

  // Arc run 5 on mai: the operator's Stop in a worker's own chat read
  // "timeout", and its manager and the main chat took the worker for one that
  // had timed out. A stop is recorded as one, the operator's as a manager's.
  it.each(["user_stop", "stop_command"])("maps the operator's stop (%s) to killed, not timeout", (abortReason) => {
    expect(
      derivePersistedSessionLifecyclePatch({
        entry: { updatedAt: 1_000, startedAt: 1_050 },
        event: {
          ts: 2_000,
          data: { phase: "end", endedAt: 1_550, aborted: true, abortReason, stopReason: "toolUse" },
        },
      }),
    ).toMatchObject({ status: "killed", abortedLastRun: true });
  });

  it("still maps any other abort to timeout", () => {
    expect(
      derivePersistedSessionLifecyclePatch({
        entry: { updatedAt: 1_000, startedAt: 1_050 },
        event: {
          ts: 2_000,
          data: { phase: "end", endedAt: 1_550, aborted: true, abortReason: "request_timeout", stopReason: "toolUse" },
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
      // The wakes the halt removed go with it: a resumed session sets its own again.
      expect(Object.hasOwn(patch, "haltedWakes")).toBe(true);
      expect(patch.haltedWakes).toBeUndefined();
      // So do the messages it dropped: a resumed session reads what is queued for it again.
      expect(Object.hasOwn(patch, "haltedInputs")).toBe(true);
      expect(patch.haltedInputs).toBeUndefined();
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

    it("stays when it is newer than the message that starts the turn, and only then", () => {
      const patchFor = (queuedAt: number) =>
        derivePersistedSessionLifecyclePatch({ entry: halted, event: start, turnFrom: MANAGER, queuedAt });
      expect(Object.hasOwn(patchFor(899), "haltedAt")).toBe(false);
      expect(Object.hasOwn(patchFor(900), "haltedAt")).toBe(true);
    });

    // Arc lane F review, re-check 2: a halted manager woken by a callback is
    // still halted, and its message does not resume the session below it.
    it("stays when its own manager is itself halted", () => {
      const patch = derivePersistedSessionLifecyclePatch({
        entry: halted,
        event: start,
        turnFrom: MANAGER,
        senderHalted: true,
      });
      expect(Object.hasOwn(patch, "haltedAt")).toBe(false);
    });

    it("is lifted by the operator's own message, whoever stopped it and whatever the row links", () => {
      expect(liftsHalt({ entry: halted, from: { operator: true }, senderHalted: false })).toBe(true);
      expect(liftsHalt({ entry: { haltedAt: 900 }, from: { operator: true }, senderHalted: false })).toBe(true);
      // A session that is not halted has nothing to lift.
      expect(liftsHalt({ entry: { spawnedBy: MANAGER }, from: { operator: true }, senderHalted: false })).toBe(false);
    });

    // A hard `worker_cancel` halts the worker it stops; the job resume that
    // revives the worker sends it nothing, so it lifts the halt itself.
    it("is lifted by the job resume that revives a cancelled worker, whoever stopped it", () => {
      expect(liftsHalt({ entry: halted, from: { jobResume: true }, senderHalted: false })).toBe(true);
      expect(liftsHalt({ entry: { haltedAt: 900 }, from: { jobResume: true }, senderHalted: false })).toBe(true);
      expect(liftsHalt({ entry: { spawnedBy: MANAGER }, from: { jobResume: true }, senderHalted: false })).toBe(false);
    });

    it("is lifted by a message from its own manager steered into a running turn, unless that manager is halted", () => {
      expect(liftsHalt({ entry: halted, from: { sessionKey: MANAGER }, senderHalted: false })).toBe(true);
      expect(liftsHalt({ entry: halted, from: { sessionKey: MANAGER }, senderHalted: true })).toBe(false);
      expect(liftsHalt({ entry: halted, from: { sessionKey: "agent:main:main" }, senderHalted: false })).toBe(false);
      expect(liftsHalt({ entry: halted, senderHalted: false })).toBe(false);
    });

    // After a move the session answers to its new manager: that one's message
    // lifts the halt, and the manager it was started under no longer does.
    it("is lifted by the manager it reports to after a move, not the one that started it", () => {
      const NEW_MANAGER = "agent:main:subagent:new-manager";
      const moved = { haltedAt: 900, spawnedBy: MANAGER, reportsTo: NEW_MANAGER };
      expect(liftsHalt({ entry: moved, from: { sessionKey: NEW_MANAGER }, senderHalted: false })).toBe(true);
      expect(liftsHalt({ entry: moved, from: { sessionKey: MANAGER }, senderHalted: false })).toBe(false);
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

// A halt can make the run it cuts raise, and that error can land after the halt
// is on the row. The row read "failed" for a run its manager had stopped.
describe("an error after a halt", () => {
  // The halt landed at 900, while the run that began at 800 was live.
  const cut = { updatedAt: 1_000, startedAt: 800, haltedAt: 900, haltedBy: "agent:main:main" };
  const error = (endedAt: number) => ({ ts: endedAt + 50, data: { phase: "error", endedAt } });

  it("from the run it cut reads as stopped, after the abort's own end and when it is the only end", () => {
    for (const status of ["killed", "running"] as const) {
      expect(derivePersistedSessionLifecyclePatch({ entry: { ...cut, status }, event: error(1_100) })).toMatchObject({
        status: "killed",
        endedAt: 1_100,
        abortedLastRun: true,
      });
    }
    // The live broadcast reads it the same way, from the halt the caller found on the row.
    expect(
      deriveGatewaySessionLifecycleSnapshot({ session: { startedAt: 800 }, event: error(1_100), haltedAt: 900 }),
    ).toMatchObject({ status: "killed", abortedLastRun: true });
  });

  it("with no halt on the row still reads as failed", () => {
    const { haltedAt: _haltedAt, haltedBy: _haltedBy, ...unhalted } = cut;
    expect(derivePersistedSessionLifecyclePatch({ entry: unhalted, event: error(1_100) })).toMatchObject({
      status: "failed",
      abortedLastRun: false,
    });
    expect(deriveGatewaySessionLifecycleSnapshot({ session: { startedAt: 800 }, event: error(1_100) })).toMatchObject({
      status: "failed",
    });
  });

  it("from a run that began after the halt reads as failed: a callback woke the halted session and it really failed", () => {
    expect(
      derivePersistedSessionLifecyclePatch({ entry: { ...cut, startedAt: 1_000 }, event: error(1_100) }),
    ).toMatchObject({ status: "failed" });
  });

  it("from before the halt reads as failed: the halt did not cause it", () => {
    expect(derivePersistedSessionLifecyclePatch({ entry: cut, event: error(850) })).toMatchObject({
      status: "failed",
    });
  });

  it("changes nothing for an end: a halt's abort reads as it always did", () => {
    expect(
      derivePersistedSessionLifecyclePatch({
        entry: cut,
        event: { ts: 1_200, data: { phase: "end", endedAt: 1_100, aborted: true, abortReason: "request_timeout" } },
      }),
    ).toMatchObject({ status: "timeout" });
  });
});

// Who an input is from, as a halt reads it (arc lane F review, re-check 2).
describe("the session an input is from", () => {
  const record = (direction: "incoming" | "outgoing") => ({
    record: { direction, fromSessionKey: "agent:main:subagent:lead" },
  });

  it("is the sender of a teammate message", () => {
    expect(resolveTurnSenderSession({ teamChat: record("incoming") })).toBe("agent:main:subagent:lead");
    expect(resolveTurnSenderSession({ teamChat: record("outgoing") })).toBeUndefined();
  });

  it("is the session an inter-session provenance names: a manager's steer or message", () => {
    expect(
      resolveTurnSenderSession({
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:subagent:lead" },
      }),
    ).toBe("agent:main:subagent:lead");
  });

  it.each([
    ["the operator's chat", { kind: "external_user" as const, sourceChannel: "webchat" }],
    ["a peer on another instance", { kind: "remote_peer" as const, sourceSessionKey: "agent:main:subagent:lead" }],
    ["the platform", { kind: "internal_system" as const, sourceSessionKey: "agent:main:subagent:lead" }],
  ])("is no session for %s", (_who, inputProvenance) => {
    expect(resolveTurnSenderSession({ inputProvenance })).toBeUndefined();
  });

  it("is no session for a timer or a callback, which carry neither", () => {
    expect(resolveTurnSenderSession({})).toBeUndefined();
    expect(resolveTurnSenderSession(undefined)).toBeUndefined();
  });
});

// Who started a run, as the notice of its end reads it (agents/session-end-notice.ts).
describe("who started a run", () => {
  const CHILD = "agent:general:subagent:a2a-child";

  it("is someone outside for the operator's own message, a contact or app, and another installation's agent", () => {
    expect(resolveRunStarter({ inputProvenance: { kind: "external_user" } })).toEqual({ outside: true });
    expect(resolveRunStarter({ inputProvenance: { kind: "remote_peer" } })).toEqual({ outside: true });
  });

  it("is the session whose message it was", () => {
    expect(
      resolveRunStarter({ inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:subagent:lead" } }),
    ).toEqual({ sessionKey: "agent:main:subagent:lead" });
  });

  it("says a message went unanswered for the session that sent it, and for nobody else", () => {
    const unanswered = { unanswered: true };
    expect(
      resolveRunStarter(
        { inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:subagent:lead" } },
        unanswered,
      ),
    ).toEqual({ sessionKey: "agent:main:subagent:lead", unanswered: true });
    expect(resolveRunStarter({ inputProvenance: { kind: "external_user" } }, unanswered)).toEqual({ outside: true });
    expect(
      resolveRunStarter({ inputSystemEntry: { type: "session-end", data: { sessionKey: CHILD } } }, unanswered),
    ).toEqual({ sessionKey: CHILD });
    expect(resolveRunStarter({ inputSystemEntry: { type: "gateway-restart" } }, unanswered)).toBeUndefined();
  });

  // Live on the dev host (2026-11-17): a worker's end woke its manager, and the
  // manager's turn on that news then woke the session above it.
  it("is the session below whose end or progress the run was started on, so news of it does not climb the tree", () => {
    expect(
      resolveRunStarter({ inputSystemEntry: { type: "session-end", data: { sessionKey: CHILD, outcome: "ended" } } }),
    ).toEqual({ sessionKey: CHILD });
    expect(
      resolveRunStarter({
        inputSystemEntry: { type: "acp-progress", data: { childSessionKey: CHILD, event: "complete" } },
      }),
    ).toEqual({ sessionKey: CHILD });
  });

  it("is nobody for a timer, a callback or a restart's resume", () => {
    expect(resolveRunStarter({ inputSystemEntry: { type: "timer-callback", data: {} } })).toBeUndefined();
    expect(resolveRunStarter({ inputSystemEntry: { type: "gateway-restart" } })).toBeUndefined();
    expect(resolveRunStarter(undefined)).toBeUndefined();
  });
});

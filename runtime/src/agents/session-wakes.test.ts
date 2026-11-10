import { describe, expect, it } from "vitest";
import { isSessionWake, type ScheduledJobLike, sessionWakeIds } from "./session-wakes.js";

const HALTED = "agent:main:subagent:a2a-notes-lead";

const timer = (sessionKey: unknown, id = "t"): ScheduledJobLike => ({
  id,
  sessionKey,
  schedule: { kind: "at" },
  payload: { kind: "sessionInput" },
});

describe("the wakes a stopped session set", () => {
  it("are its timers, repeating ones included, and its one-shot tasks", () => {
    expect(isSessionWake(timer(HALTED), HALTED)).toBe(true);
    expect(
      isSessionWake(
        { id: "r", sessionKey: HALTED, schedule: { kind: "every" }, payload: { kind: "sessionInput" } },
        HALTED,
      ),
    ).toBe(true);
    expect(
      isSessionWake({ id: "o", sessionKey: HALTED, schedule: { kind: "at" }, payload: { kind: "agentTurn" } }, HALTED),
    ).toBe(true);
  });

  it("leave a recurring task bound to it, a standing schedule", () => {
    for (const kind of ["every", "cron"]) {
      expect(
        isSessionWake({ id: "s", sessionKey: HALTED, schedule: { kind }, payload: { kind: "agentTurn" } }, HALTED),
      ).toBe(false);
    }
  });

  // Hostile: a stop reaches only the sessions in the branch, matched exactly.
  it.each([
    ["another session's timer", "agent:main:subagent:a2a-other"],
    ["the manager above's timer", "agent:main:aa:main-chat"],
    ["a thread of the session, which is another key", `${HALTED}:thread:7`],
    ["a key that only starts the same", `${HALTED}x`],
    ["a different case", HALTED.toUpperCase()],
    ["no binding at all", undefined],
    ["a binding that is not a string", { key: HALTED }],
  ])("leave %s", (_what, sessionKey) => {
    expect(isSessionWake(timer(sessionKey), HALTED)).toBe(false);
  });

  it("are never matched against an empty key", () => {
    expect(isSessionWake(timer(""), "")).toBe(false);
  });

  it("are listed by id, in order, skipping jobs with no usable id", () => {
    expect(
      sessionWakeIds(
        [
          timer(HALTED, "t1"),
          timer("agent:main:subagent:a2a-other", "t2"),
          { ...timer(HALTED), id: undefined },
          timer(HALTED, "t3"),
        ],
        HALTED,
      ),
    ).toEqual(["t1", "t3"]);
  });
});

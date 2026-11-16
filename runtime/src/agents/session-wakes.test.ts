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
  it("are its one-shot timers and the one-shot tasks it created", () => {
    expect(isSessionWake(timer(HALTED), HALTED)).toBe(true);
    expect(
      isSessionWake({ id: "o", sessionKey: HALTED, schedule: { kind: "at" }, payload: { kind: "agentTurn" } }, HALTED),
    ).toBe(true);
  });

  // Arc lane F review, finding 1: an operator's reminder bound to a helper's
  // chat, a job made from the UI, and every recurring job are not the
  // session's own follow-ups, and a halt leaves them.
  it.each([
    ["a one-shot an operator asked for in the helper's chat", { provider: "telegram", senderId: "42" }],
    ["a one-shot made from the dashboard", { provider: "webchat", senderId: "control-ui" }],
  ])("leave %s", (_what, createdBy) => {
    expect(isSessionWake({ ...timer(HALTED), createdBy }, HALTED)).toBe(false);
  });

  // Re-check of the lane F review, finding 1(a): a halted manager's own
  // repeating timer woke it. A timer the session set is its own, whatever
  // its schedule.
  it.each(["every", "cron", "times"])("are its own timers that repeat on a %s schedule", (kind) => {
    expect(
      isSessionWake({ id: "r", sessionKey: HALTED, schedule: { kind }, payload: { kind: "sessionInput" } }, HALTED),
    ).toBe(true);
  });

  it.each(["every", "cron", "times"])("leave a recurring %s task, a standing schedule", (kind) => {
    expect(
      isSessionWake({ id: "r", sessionKey: HALTED, schedule: { kind }, payload: { kind: "agentTurn" } }, HALTED),
    ).toBe(false);
  });

  it("leave a repeating timer a person asked for", () => {
    expect(
      isSessionWake(
        {
          id: "r",
          sessionKey: HALTED,
          createdBy: { provider: "telegram", senderId: "42" },
          schedule: { kind: "every" },
          payload: { kind: "sessionInput" },
        },
        HALTED,
      ),
    ).toBe(false);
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

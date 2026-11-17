import { describe, expect, it } from "vitest";
import type { CronJob } from "../cron/types.js";
import {
  haltedWakeOf,
  isSessionWake,
  rebindPatch,
  type ScheduledJobLike,
  sessionWakeIds,
  wakeAgainFor,
  wakeText,
} from "./session-wakes.js";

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

// Frank, 2026-11-17: a halt removed the wake a manager had set for its
// deadline, and nothing told its replacement a deadline existed. The halt now
// keeps each removed wake, and a take-over sets it again or says it passed.
describe("a removed wake, kept and given to the session that takes the position over", () => {
  const NOW = Date.UTC(2026, 10, 17, 9, 0, 0);
  const NEW = "agent:writer:subagent:a2a-new";
  const owners = { from: { sessionKey: HALTED, agentId: "main" }, to: { sessionKey: NEW, agentId: "writer" } };
  const job = (over: Partial<CronJob> = {}): CronJob =>
    ({
      id: "j1",
      agentId: "main",
      sessionKey: HALTED,
      name: "Timer: check the review",
      enabled: true,
      deleteAfterRun: true,
      createdAtMs: 1,
      updatedAtMs: 1,
      schedule: { kind: "at", at: new Date(NOW + 60_000).toISOString() },
      sessionTarget: `session:${HALTED}`,
      wakeMode: "now",
      payload: { kind: "sessionInput", systemMessage: "Check the review.", uiMessage: "Review check", maxRuns: 1 },
      delivery: { mode: "none" },
      state: { nextRunAtMs: NOW + 60_000 },
      ...over,
    }) as CronJob;

  it("keeps the job as it can be added again, bound to no session, and when it was due", () => {
    const wake = haltedWakeOf(job({ createdBy: undefined }));

    expect(wake.dueAtMs).toBe(NOW + 60_000);
    expect(wake.job).not.toHaveProperty("id");
    expect(wake.job).not.toHaveProperty("sessionKey");
    expect(wake.job).not.toHaveProperty("state");
    expect(wakeText(wake)).toBe("Check the review.");
  });

  it("keeps a repeating timer's callbacks still to come, not those it already made", () => {
    const wake = haltedWakeOf(
      job({
        schedule: { kind: "every", everyMs: 60_000, anchorMs: NOW - 120_000 },
        payload: { kind: "sessionInput", systemMessage: "Poll.", uiMessage: "Poll", maxRuns: 5 },
        state: { nextRunAtMs: NOW + 60_000, completedRuns: 2 },
      }),
    );

    expect(wake.job.payload).toMatchObject({ maxRuns: 3 });
  });

  it("sets one still to come again for the new session, on its agent, its target naming the new session", () => {
    const again = wakeAgainFor(haltedWakeOf(job()), owners, NOW);

    expect(again).toEqual({
      kind: "set",
      job: expect.objectContaining({ sessionKey: NEW, sessionTarget: `session:${NEW}`, agentId: "writer" }),
    });
  });

  it("does not fire a one-shot whose time went by while the position was empty: it passed", () => {
    const past = haltedWakeOf(
      job({ schedule: { kind: "at", at: new Date(NOW - 1).toISOString() }, state: { nextRunAtMs: NOW - 1 } }),
    );

    expect(wakeAgainFor(past, owners, NOW)).toEqual({ kind: "passed" });
  });

  it("sets a repeating one again whatever its anchor, the scheduler working out its next time", () => {
    const repeating = haltedWakeOf(
      job({ schedule: { kind: "every", everyMs: 60_000, anchorMs: NOW - 3_600_000 }, state: { nextRunAtMs: NOW - 5 } }),
    );

    expect(wakeAgainFor(repeating, owners, NOW)).toMatchObject({ kind: "set" });
  });

  it("moves a live wake by its key and target, leaving a target that names no session as it is", () => {
    expect(rebindPatch({ sessionTarget: `session:${HALTED}`, agentId: "main" }, owners)).toEqual({
      sessionKey: NEW,
      sessionTarget: `session:${NEW}`,
      agentId: "writer",
    });
    expect(rebindPatch({ sessionTarget: "isolated" }, owners)).toEqual({ sessionKey: NEW, sessionTarget: "isolated" });
  });

  // Review of the take-over's wakes, finding 1: a manager's one-shot set to
  // wake one of its workers must keep waking that worker, as its agent.
  it("keeps a target that names another session, and an agent that is not the old holder's", () => {
    const WORKER = "agent:coder:subagent:a2a-worker";
    const forWorker = job({
      agentId: "coder",
      sessionTarget: `session:${WORKER}`,
      payload: { kind: "agentTurn", message: "Wake the worker." },
    });

    expect(wakeAgainFor(haltedWakeOf(forWorker), owners, NOW)).toEqual({
      kind: "set",
      job: expect.objectContaining({ sessionKey: NEW, sessionTarget: `session:${WORKER}`, agentId: "coder" }),
    });
    expect(rebindPatch(forWorker, owners)).toEqual({
      sessionKey: NEW,
      sessionTarget: `session:${WORKER}`,
      agentId: "coder",
    });
  });

  // Finding 7: a retry backoff moves the scheduler's next run, not a one-shot's own time.
  it("takes a one-shot's time from its schedule, so one past due under a backoff counts as passed", () => {
    const backedOff = haltedWakeOf(
      job({
        schedule: { kind: "at", at: new Date(NOW - 60_000).toISOString() },
        state: { nextRunAtMs: NOW + 600_000 },
      }),
    );

    expect(wakeAgainFor(backedOff, owners, NOW)).toEqual({ kind: "passed" });
  });
});

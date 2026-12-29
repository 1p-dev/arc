/**
 * The scheduled jobs a turn descends from travel with its origin and are never
 * dropped on the way (`sessions/turn-scheduled-jobs.ts`): what a send stamps,
 * what a stored message keeps, and what a stated origin cannot narrow away.
 */

import { describe, expect, it } from "vitest";
import { normalizeInputProvenance } from "./input-provenance.js";
import { narrowStatedOrigin, turnProvenanceStamp } from "./message-origin.js";
import {
  MAX_KEPT_TURN_SCHEDULED_JOBS,
  MAX_TURN_SCHEDULED_JOBS,
  mergeScheduledJobs,
  mergeScheduledJobsCarriers,
  normalizeScheduledJobs,
  scheduledJobMakerStampOf,
  scheduledJobOfEventContext,
  scheduledJobsOverflowed,
  storedTurnScheduledJobs,
  timerCallbackScheduledJobs,
} from "./turn-scheduled-jobs.js";

describe("the scheduled jobs a turn carries", () => {
  it("are stamped on a send with the origin, and nothing for a turn with none", () => {
    expect(turnProvenanceStamp({ origin: "operator", passedOn: false, scheduledJobs: ["job-1"] })).toEqual({
      origin: "operator",
      scheduledJobs: ["job-1"],
    });
    expect(turnProvenanceStamp({ origin: "operator", passedOn: false })).toEqual({ origin: "operator" });
    expect(turnProvenanceStamp(undefined)).toEqual({});
  });

  it("are kept by a stored message's provenance, cleaned, and dropped when they are not a list of ids", () => {
    expect(
      normalizeInputProvenance({ kind: "inter_session", scheduledJobs: [" job-1 ", "", 7, "job-1", "job-2"] }),
    ).toMatchObject({ scheduledJobs: ["job-1", "job-2"] });
    expect(normalizeInputProvenance({ kind: "inter_session", scheduledJobs: "job-1" })).not.toHaveProperty(
      "scheduledJobs",
    );
  });

  // Hostile: a caller stating an origin for its turn must not lose the jobs the run holds.
  it("survive a stated origin, which adds jobs and never takes the held ones away", () => {
    const held = { origin: "operator" as const, passedOn: false, scheduledJobs: ["job-1"] };
    expect(narrowStatedOrigin({ origin: "operator", passedOn: false }, held).scheduledJobs).toEqual(["job-1"]);
    expect(
      narrowStatedOrigin({ origin: "operator", passedOn: false, scheduledJobs: ["job-2"] }, held).scheduledJobs,
    ).toEqual(["job-2", "job-1"]);
  });

  // The review of lane G, L1: a list cut to the limit dropped the jobs past it, so a turn descending from
  // seventeen jobs was judged on sixteen. It keeps one more than the limit, and that marks it overflowed.
  it("are bounded once each, keeping one past the limit so an overflow shows and is never cut away", () => {
    const many = Array.from({ length: MAX_TURN_SCHEDULED_JOBS + 5 }, (_, index) => `job-${index}`);
    const kept = mergeScheduledJobs(many, many);
    expect(kept).toHaveLength(MAX_KEPT_TURN_SCHEDULED_JOBS);
    expect(scheduledJobsOverflowed(kept)).toBe(true);
    expect(scheduledJobsOverflowed(normalizeScheduledJobs(many))).toBe(true);
    expect(scheduledJobsOverflowed(many.slice(0, MAX_TURN_SCHEDULED_JOBS))).toBe(false);
    expect(normalizeScheduledJobs([])).toBeUndefined();
  });

  it("stay overflowed through every hop that copies them", () => {
    const many = Array.from({ length: MAX_TURN_SCHEDULED_JOBS + 1 }, (_, index) => `job-${index}`);
    const sent = turnProvenanceStamp({ origin: "operator", passedOn: false, scheduledJobs: many });
    const stored = normalizeInputProvenance({ kind: "inter_session", ...sent });
    expect(scheduledJobsOverflowed(stored?.scheduledJobs)).toBe(true);
  });

  it("are read from a stored turn under either name: the list, and the single id an older build stored", () => {
    expect(storedTurnScheduledJobs({ scheduledJobs: ["job-1"] })).toEqual(["job-1"]);
    expect(storedTurnScheduledJobs({ scheduledJob: "job-old" })).toEqual(["job-old"]);
    expect(storedTurnScheduledJobs({ scheduledJobs: ["job-1"], scheduledJob: "job-old" })).toEqual([
      "job-1",
      "job-old",
    ]);
    expect(storedTurnScheduledJobs({ scheduledJob: 7 })).toBeUndefined();
    expect(storedTurnScheduledJobs(undefined)).toBeUndefined();
  });

  it("are read from a scheduled event's context key, and from nothing else", () => {
    expect(scheduledJobOfEventContext("cron:job-1")).toBe("job-1");
    expect(scheduledJobOfEventContext("cron:job-1:auto-disabled")).toBe("job-1");
    expect(scheduledJobOfEventContext("exec:job-1")).toBeUndefined();
    expect(scheduledJobOfEventContext(undefined)).toBeUndefined();
  });
});

// Frank, 23 Nov 2026: "the timer ofc should carry the owner mark right?". Each job id travels with the maker stamp
// the scheduler took from its job as it fired, so the harness rule never needs the stored job.
describe("the maker stamp each scheduled job carries", () => {
  const MAIN = { makerSessionKey: "agent:main:main", timer: true as const };

  it("travels with its id through a send, a stored message and a stated origin", () => {
    const turn = {
      origin: "operator" as const,
      passedOn: false,
      scheduledJobs: ["t-1"],
      scheduledJobMakers: { "t-1": MAIN },
    };
    const sent = turnProvenanceStamp(turn);
    expect(sent).toEqual({ origin: "operator", scheduledJobs: ["t-1"], scheduledJobMakers: { "t-1": MAIN } });
    expect(normalizeInputProvenance({ kind: "inter_session", ...sent })?.scheduledJobMakers).toEqual({ "t-1": MAIN });
    expect(narrowStatedOrigin({ origin: "operator", passedOn: true }, turn).scheduledJobMakers).toEqual({
      "t-1": MAIN,
    });
  });

  it("is cleaned, and kept only for an id the carrier lists", () => {
    const stored = normalizeInputProvenance({
      kind: "inter_session",
      scheduledJobs: ["t-1", "t-2"],
      scheduledJobMakers: {
        " t-1 ": { writtenBy: "operator", makerSessionKey: "  ", timer: "yes", extra: 1 },
        "t-2": "operator",
        "t-unlisted": { writtenBy: "operator" },
      },
    });
    expect(stored?.scheduledJobMakers).toEqual({ "t-1": { writtenBy: "operator" } });
    expect(normalizeInputProvenance({ kind: "inter_session", scheduledJobMakers: { "t-1": MAIN } })).not.toHaveProperty(
      "scheduledJobMakers",
    );
  });

  // Hostile: carriers that disagree on who made a job leave it unstamped, so it is judged as stored, never by the
  // stamp a later hop states.
  it("is dropped where two carriers disagree on it, and kept where they agree", () => {
    const merged = mergeScheduledJobsCarriers(
      { scheduledJobs: ["t-1", "t-2"], scheduledJobMakers: { "t-1": MAIN, "t-2": MAIN } },
      { scheduledJobs: ["t-1", "t-2"], scheduledJobMakers: { "t-1": { writtenBy: "operator" }, "t-2": MAIN } },
    );
    expect(merged).toEqual({ scheduledJobs: ["t-1", "t-2"], scheduledJobMakers: { "t-2": MAIN } });
  });

  // Hostile: a job id that names an object's own machinery is an id like any other.
  it("never reads a stamp off an object's prototype, and keeps an id such as __proto__ as an id", () => {
    const parsed: unknown = JSON.parse('{"__proto__": {"writtenBy": "operator"}}');
    const stored = normalizeInputProvenance({
      kind: "inter_session",
      scheduledJobs: ["constructor", "__proto__"],
      scheduledJobMakers: parsed,
    });
    expect(scheduledJobMakerStampOf(stored?.scheduledJobMakers, "constructor")).toBeUndefined();
    expect(scheduledJobMakerStampOf(stored?.scheduledJobMakers, "__proto__")).toEqual({ writtenBy: "operator" });
    expect(Object.getPrototypeOf(stored?.scheduledJobMakers)).toBe(Object.prototype);
  });

  it("is read from a timer's callback entry, and an older build's entry gives its timer the session stamp it carried", () => {
    expect(
      timerCallbackScheduledJobs({
        timerId: "t-1",
        parentJobs: ["job-w"],
        scheduledJobMakers: { "t-1": { writtenBy: "operator", timer: true }, "job-w": MAIN },
      }),
    ).toEqual({
      scheduledJobs: ["t-1", "job-w"],
      scheduledJobMakers: { "t-1": { writtenBy: "operator", timer: true }, "job-w": MAIN },
    });
    expect(timerCallbackScheduledJobs({ timerId: "t-1", makerSessionKey: "agent:main:main" })).toEqual({
      scheduledJobs: ["t-1"],
      scheduledJobMakers: { "t-1": MAIN },
    });
    expect(timerCallbackScheduledJobs({ timerId: "t-1" })).toEqual({ scheduledJobs: ["t-1"] });
    expect(timerCallbackScheduledJobs({ makerSessionKey: "agent:main:main" })).toEqual({});
  });

  it("keeps own jobs distinct from receivedScheduledJobs across narrowStatedOrigin and turnProvenanceStamp", () => {
    const held = {
      origin: "operator" as const,
      passedOn: true,
      scheduledJobs: ["t-recv", "t-own"],
      scheduledJobMakers: { "t-recv": MAIN, "t-own": MAIN },
      receivedScheduledJobs: ["t-recv"],
    };

    const narrowedFromHeld = narrowStatedOrigin({ origin: "operator", passedOn: false }, held);
    expect(narrowedFromHeld.scheduledJobs).toEqual(["t-recv", "t-own"]);
    expect(turnProvenanceStamp(narrowedFromHeld)).toMatchObject({
      scheduledJobs: ["t-own"],
      scheduledJobMakers: { "t-own": MAIN },
    });

    const narrowedWithStatedOwn = narrowStatedOrigin(
      {
        origin: "operator",
        passedOn: false,
        scheduledJobs: ["t-recv", "t-own"],
        scheduledJobMakers: { "t-own": MAIN },
      },
      {
        origin: "operator",
        passedOn: true,
        scheduledJobs: ["t-recv"],
        scheduledJobMakers: { "t-recv": MAIN },
        receivedScheduledJobs: ["t-recv"],
      },
    );
    expect(turnProvenanceStamp(narrowedWithStatedOwn)).toMatchObject({
      scheduledJobs: ["t-own"],
      scheduledJobMakers: { "t-own": MAIN },
    });

    // Mirrors subagent-spawn firstTaskProvenance when stated origin is undefined.
    const spawned = turnProvenanceStamp({
      ...held,
      ...mergeScheduledJobsCarriers({ scheduledJobs: undefined, scheduledJobMakers: undefined }, held),
    });
    expect(spawned).toMatchObject({
      scheduledJobs: ["t-own"],
      scheduledJobMakers: { "t-own": MAIN },
    });
  });

  it("keeps non-timer parents separate from a malformed timer-callback lacking timer: true", () => {
    const NON_TIMER = { makerSessionKey: "agent:main:main" };
    const entry = timerCallbackScheduledJobs({
      timerId: "t-1",
      parentJobs: ["c-1"],
      scheduledJobMakers: { "t-1": NON_TIMER, "c-1": NON_TIMER },
    });
    expect(entry).toEqual({
      scheduledJobs: ["t-1", "c-1"],
      scheduledJobMakers: { "t-1": NON_TIMER, "c-1": NON_TIMER },
    });
    expect(mergeScheduledJobsCarriers(undefined, entry)).toEqual(entry);
  });
});

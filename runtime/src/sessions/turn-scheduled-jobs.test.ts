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
  normalizeScheduledJobs,
  scheduledJobOfEventContext,
  scheduledJobsOverflowed,
  storedTurnScheduledJobs,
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

  // The review of lane G (eddd3a0a5b), L1: a list cut to the limit dropped the jobs past it, so a turn descending from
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

  it("are read from a stored turn under either name: the list, and the single id the build with eddd3a0a5b stored", () => {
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

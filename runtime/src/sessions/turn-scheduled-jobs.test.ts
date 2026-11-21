/**
 * The scheduled jobs a turn descends from travel with its origin and are never
 * dropped on the way (`sessions/turn-scheduled-jobs.ts`): what a send stamps,
 * what a stored message keeps, and what a stated origin cannot narrow away.
 */

import { describe, expect, it } from "vitest";
import { normalizeInputProvenance } from "./input-provenance.js";
import { narrowStatedOrigin, turnProvenanceStamp } from "./message-origin.js";
import {
  MAX_TURN_SCHEDULED_JOBS,
  mergeScheduledJobs,
  normalizeScheduledJobs,
  scheduledJobOfEventContext,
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

  it("are bounded, once each", () => {
    const many = Array.from({ length: MAX_TURN_SCHEDULED_JOBS + 5 }, (_, index) => `job-${index}`);
    expect(mergeScheduledJobs(many, many)).toHaveLength(MAX_TURN_SCHEDULED_JOBS);
    expect(normalizeScheduledJobs([])).toBeUndefined();
  });

  it("are read from a scheduled event's context key, and from nothing else", () => {
    expect(scheduledJobOfEventContext("cron:job-1")).toBe("job-1");
    expect(scheduledJobOfEventContext("cron:job-1:auto-disabled")).toBe("job-1");
    expect(scheduledJobOfEventContext("exec:job-1")).toBeUndefined();
    expect(scheduledJobOfEventContext(undefined)).toBeUndefined();
  });
});

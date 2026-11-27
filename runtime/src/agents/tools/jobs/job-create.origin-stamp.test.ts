/**
 * `job_create` starts the coordinator with a first task stamped with the creating turn's origin
 * (`coordinatorStartProvenance`), so an inside turn's coordinator is inside and an outside turn's stays outside
 * (T-inside-rule, trust point 3: every inside runtime source of inter_session stamps). A turn nothing stamped
 * stamps nothing, which reads as outside.
 */
import { afterEach, describe, expect, it } from "vitest";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../turn-origin.js";
import { coordinatorStartProvenance, jobCreatingTurnOrigin } from "./job-create.js";

afterEach(() => {
  resetRunTurnOriginsForTest();
});

describe("job_create stamps the coordinator's first task with the creating turn's origin", () => {
  it("an operator turn stamps operator", () => {
    expect(coordinatorStartProvenance("agent:main:main", { origin: "operator", passedOn: false })).toEqual({
      kind: "inter_session",
      sourceSessionKey: "agent:main:main",
      sourceTool: "job_create",
      origin: "operator",
    });
  });

  it.each(["contact", "remote", "hook", "api", "cron"] as const)(
    "a %s turn's coordinator carries that origin",
    (origin) => {
      expect(coordinatorStartProvenance("agent:main:main", { origin, passedOn: true }).origin).toBe(origin);
    },
  );

  it("a turn with no origin stamps none", () => {
    expect(coordinatorStartProvenance("agent:main:main", { passedOn: true })).not.toHaveProperty("origin");
  });

  it("carries the scheduled jobs the creating turn descends from", () => {
    const provenance = coordinatorStartProvenance("agent:main:main", {
      origin: "operator",
      passedOn: false,
      scheduledJobs: ["job-a"],
      scheduledJobMakers: { "job-a": { writtenBy: "operator", timer: true } },
    });
    expect(provenance).toMatchObject({ scheduledJobs: ["job-a"] });
  });
});

describe("the creating turn's origin, as job_create reads it", () => {
  it("narrows an origin the caller states by the one its run holds, never widens it (A-1127-14 review)", () => {
    holdRunTurnOrigin("run-group", { origin: "group", passedOn: true });
    expect(jobCreatingTurnOrigin({ runId: "run-group", origin: { origin: "direct", passedOn: true } }).origin).toBe(
      "group",
    );
    holdRunTurnOrigin("run-op", { origin: "operator", passedOn: false });
    expect(jobCreatingTurnOrigin({ runId: "run-op", origin: { origin: "direct", passedOn: true } }).origin).toBe(
      "direct",
    );
    // A run this process does not hold: none, outside, never the stated `direct`.
    expect(
      jobCreatingTurnOrigin({ runId: "run-gone", origin: { origin: "direct", passedOn: true } }).origin,
    ).toBeUndefined();
  });

  it("reads the run's own origin when none is stated, and none from a call with neither", () => {
    holdRunTurnOrigin("run-direct", { origin: "direct", passedOn: true });
    expect(jobCreatingTurnOrigin({ runId: "run-direct" }).origin).toBe("direct");
    expect(jobCreatingTurnOrigin(undefined)).toEqual({ passedOn: true });
  });
});

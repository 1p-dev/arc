import { describe, expect, it } from "vitest";

import { orderJobRuns } from "../../plugin/src/job-runs.js";
import type { Run } from "openclaw/plugin-sdk/easy-orchestration";

function run(id: string, createdAt: string): Run {
  return {
    id,
    jobId: "job-run-order",
    instruction: id,
    createdAt,
    status: "done",
    tasks: [],
    dependsOn: [],
    order: 0,
  };
}

describe("orderJobRuns", () => {
  it("keeps the recorded order and appends untracked authoritative runs chronologically", () => {
    const trackedFirst = run("tracked-first", "2026-07-21T12:00:00.000Z");
    const trackedSecond = run("tracked-second", "2026-07-21T11:00:00.000Z");
    const orphanFirst = run("orphan-first", "2026-07-21T13:00:00.000Z");
    const orphanSecond = run("orphan-second", "2026-07-21T14:00:00.000Z");

    const ordered = orderJobRuns(
      { runs: [trackedFirst.id, "missing-run", trackedSecond.id] },
      [orphanSecond, trackedSecond, orphanFirst, trackedFirst],
    );

    expect(ordered.map((candidate) => candidate.id)).toEqual([
      trackedFirst.id,
      trackedSecond.id,
      orphanFirst.id,
      orphanSecond.id,
    ]);
  });
});

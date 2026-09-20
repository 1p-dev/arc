import { describe, expect, it } from "vitest";
import {
  type CronOwnerIncident,
  type CronOwnerNotice,
  type CronOwnerNoticeDecision,
  formatCronOwnerNoticeText,
  nextIncidentNoticeAt,
  stepCronOwnerIncident,
} from "./owner-notice.js";
import type { CronJob } from "./types.js";

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "1667be77",
    name: "Morning triage",
    enabled: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    schedule: { kind: "cron", expr: "0 7 * * *", tz: "Europe/London" },
    sessionTarget: "isolated",
    wakeMode: "next-sentry",
    payload: { kind: "agentTurn", message: "triage the inbox", timeoutSeconds: 600 },
    state: {},
    ...overrides,
  } as CronJob;
}

const RUN_AT_MS = Date.UTC(2026, 8, 20, 6, 0, 0);
const NO_INCIDENT: CronOwnerIncident = { failures: 0, successes: 0 };

function step(params: Partial<CronOwnerNoticeDecision> & { incident?: CronOwnerIncident } = {}) {
  return stepCronOwnerIncident({
    job: makeJob(),
    status: "error",
    runAtMs: RUN_AT_MS,
    incident: NO_INCIDENT,
    ...params,
  });
}

/** Walk a run of outcomes through the incident the way `applyJobResult` does. */
function walk(runs: Array<Partial<CronOwnerNoticeDecision>>, job = makeJob()) {
  let incident: CronOwnerIncident = NO_INCIDENT;
  const notices: CronOwnerNotice[] = [];
  for (const run of runs) {
    const result = stepCronOwnerIncident({
      job,
      status: "error",
      runAtMs: RUN_AT_MS,
      ...run,
      incident,
    });
    incident = result.incident;
    if (result.notice) {
      notices.push(result.notice);
      // The scheduler only marks the slot once the queue accepts the notice.
      if (result.notice.outcome !== "recovered") {
        incident = { ...incident, notifiedAt: result.notice.failureCount };
      }
    }
  }
  return { incident, notices };
}

describe("stepCronOwnerIncident", () => {
  it("opens an incident on the first failure", () => {
    const { incident, notice } = step();
    expect(notice).toMatchObject({ outcome: "failed", failureCount: 1, jobId: "1667be77" });
    expect(incident).toMatchObject({ failures: 1, successes: 0 });
  });

  it("names the ceiling that actually fired", () => {
    const { notice } = step({ errorKind: "timeout", timeoutMs: 600_000 });
    expect(notice).toMatchObject({ outcome: "timed-out", timeoutSeconds: 600 });
    expect(formatCronOwnerNoticeText(notice!)).toContain("600s ceiling");
  });

  it("claims no ceiling for an abort that was not the timeout policy", () => {
    // A gateway drain aborts the run without a ceiling having fired.
    const { notice } = step({ errorKind: undefined, timeoutMs: undefined });
    expect(notice?.outcome).toBe("failed");
    expect(notice?.timeoutSeconds).toBeUndefined();
    expect(formatCronOwnerNoticeText(notice!)).not.toContain("ceiling");
  });

  it("separates a dead delivery path from the run failing", () => {
    const { notice } = step({
      job: makeJob({ delivery: { mode: "announce", channel: "telegram", to: "19098680" } }),
      errorKind: "delivery-target",
    });
    expect(notice?.outcome).toBe("delivery-failed");
    expect(formatCronOwnerNoticeText(notice!)).toContain("could not deliver it");
  });

  it("counts an ok run whose delivery was tried and missed as a failure", () => {
    const { notice, incident } = step({ status: "ok", deliveryOutcome: "missed" });
    expect(notice?.outcome).toBe("delivery-failed");
    expect(incident.failures).toBe(1);
  });

  it("raises nothing for a delivery the runtime suppressed on purpose", () => {
    // Every one of these is a healthy run. A stale drop is every startup
    // catch-up after an outage over three hours, and best-effort is the
    // documented "raise nothing if you cannot send".
    for (const deliveryOutcome of [
      "suppressed-stale",
      "suppressed-other",
      "best-effort-missed",
      "delivered",
      "not-requested",
    ] as const) {
      const { notice, incident } = step({ status: "ok", deliveryOutcome });
      expect(notice, deliveryOutcome).toBeNull();
      expect(incident.failures, deliveryOutcome).toBe(0);
    }
  });

  it("lets a skipped run change nothing at all", () => {
    const open: CronOwnerIncident = { failures: 3, successes: 1, notifiedAt: 2 };
    // An operator cancel is recorded as "skipped" on purpose: they stopped it
    // themselves, so it is neither a failure nor progress towards recovery.
    expect(step({ status: "skipped", incident: open })).toEqual({ incident: open, notice: null });
  });

  it("doubles the threshold instead of speaking on every failure", () => {
    const { notices } = walk(Array.from({ length: 8 }, () => ({ errorKind: "timeout" as const })));
    expect(notices.map((notice) => notice.failureCount)).toEqual([1, 2, 4, 8]);
    expect(nextIncidentNoticeAt(8)).toBe(16);
    expect(nextIncidentNoticeAt(undefined)).toBe(1);
  });

  it("does not restart the cadence for a task that flaps", () => {
    // The regression F1 named: twelve alternating runs used to be twelve
    // notices, because one success reset the threshold to 1 every cycle.
    const runs = Array.from({ length: 12 }, (_, index) =>
      index % 2 === 0 ? { status: "error" as const } : { status: "ok" as const },
    );
    const { notices } = walk(runs);
    expect(notices.length).toBeLessThanOrEqual(4);
    expect(notices.map((notice) => notice.failureCount)).toEqual([1, 2, 4]);
    expect(notices.some((notice) => notice.outcome === "recovered")).toBe(false);
  });

  it("keeps reaching the owner through a cancel-then-fail loop", () => {
    // F3: the counter used to reset on a cancel while the threshold did not,
    // so the threshold became unreachable and the owner was silenced for good.
    const { notices } = walk([
      { status: "error" },
      { status: "skipped" },
      { status: "error" },
      { status: "skipped" },
      { status: "error" },
    ]);
    expect(notices.map((notice) => notice.failureCount)).toEqual([1, 2]);
  });

  it("closes an incident only after three clean runs in a row", () => {
    const { notices, incident } = walk([
      { status: "error" },
      { status: "error" },
      { status: "ok" },
      { status: "ok" },
      { status: "ok" },
    ]);
    expect(notices.map((notice) => notice.outcome)).toEqual(["failed", "failed", "recovered"]);
    expect(notices.at(-1)).toMatchObject({ failureCount: 2 });
    expect(incident).toEqual({ failures: 0, successes: 0 });
    expect(formatCronOwnerNoticeText(notices.at(-1)!)).toContain("working again");
  });

  it("stays quiet about a schedule that simply works", () => {
    const { notices } = walk([{ status: "ok" }, { status: "ok" }, { status: "ok" }, { status: "ok" }]);
    expect(notices).toEqual([]);
  });

  it("honours failureAlert: false as the owner opting out", () => {
    const { notices } = walk([{ status: "error" }, { status: "error" }], makeJob({ failureAlert: false }));
    expect(notices).toEqual([]);
  });

  it("carries runtime facts only, never the recorded error text", () => {
    // F2: the recorded error can be the model's own TASK FAILED line or a
    // tool's error payload, and this entry is durable trusted context in the
    // owner's chat. Only classified facts may travel.
    const { notice } = step({ errorKind: "timeout", timeoutMs: 600_000, reason: "rate_limit" });
    expect(Object.keys(notice!).toSorted()).toEqual([
      "failureCount",
      "jobId",
      "jobName",
      "outcome",
      "reason",
      "runAtMs",
      "timeoutSeconds",
    ]);

    const text = formatCronOwnerNoticeText(notice!);
    expect(text).toContain('"Morning triage"');
    expect(text).toContain("1667be77");
    expect(text).toContain("2026-09-20T06:00:00.000Z");
    expect(text).toContain("Classified reason: rate_limit.");
    expect(text).toContain("/cron/1667be77");
    expect(text).toContain("do not quote the task's output");
  });
});

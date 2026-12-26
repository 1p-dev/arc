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

  it("tells the owner of a job stopped after acting that part of its work may be done, past the usual count", () => {
    // An incident already told at 2 failures would hold the 3rd back; a stop after acting is told regardless.
    const { notice } = step({ incident: { failures: 2, successes: 0, notifiedAt: 2 }, stoppedAfterActing: true });
    expect(notice).toMatchObject({ outcome: "failed", acted: true });
    const text = formatCronOwnerNoticeText(notice!);
    expect(text).toContain("part of its work may be done");
    expect(text).toContain("Arc will not run it again by itself");
  });

  it("adds, for a job in the main chat, that the chat may carry on with the work", () => {
    const { notice } = step({ stoppedAfterActing: true, mainChat: true, job: makeJob({ sessionTarget: "main" }) });
    expect(notice).toMatchObject({ acted: true, mainChat: true });
    expect(formatCronOwnerNoticeText(notice!)).toContain("may still carry on with the work");
  });

  it("names no main chat for a main job that ran in a session of its own", () => {
    const { notice } = step({ stoppedAfterActing: true, mainChat: false, job: makeJob({ sessionTarget: "main" }) });
    expect(notice).toMatchObject({ acted: true });
    expect(notice?.mainChat).toBeUndefined();
    expect(formatCronOwnerNoticeText(notice!)).not.toContain("main chat");
  });

  it("says nothing of the kind for an ordinary failure", () => {
    const { notice } = step();
    expect(notice?.acted).toBeUndefined();
    expect(formatCronOwnerNoticeText(notice!)).not.toContain("part of its work may be done");
  });

  it("says a task did not run because its agent's settings could not be read, and promises no other try", () => {
    const { notice } = step({ errorKind: "agent-settings-unreadable", settingsUnreadable: { inARow: 1 } });
    expect(notice).toMatchObject({ outcome: "failed", settingsUnreadable: true });
    expect(notice?.settingsRetry).toBeUndefined();
    const text = formatCronOwnerNoticeText(notice!);
    expect(text).toContain("did not run because Arc could not read the settings of the agent it runs on");
    expect(text).toContain("do not promise it");
    expect(text).not.toContain("did not finish");
  });

  it.each([
    ["scheduled", "Arc tries it again by itself"],
    ["switched-off", "The task is switched off, so Arc will not try it again by itself"],
    ["scheduler-off", "Scheduled tasks are switched off on this Arc, so Arc will not try it again by itself"],
    ["unknown", "do not promise it"],
  ] as const)("tells the agent what holds of another try when it is %s", (settingsRetry, words) => {
    const { notice } = step({ errorKind: "agent-settings-unreadable", settingsUnreadable: { inARow: 1 } });
    expect(formatCronOwnerNoticeText({ ...notice!, settingsRetry })).toContain(words);
  });

  it("tells the owner once for refusals in a row, however many tries they take", () => {
    const refusals = [1, 2, 3, 4, 5].map((inARow) => ({
      errorKind: "agent-settings-unreadable" as const,
      settingsUnreadable: { inARow },
    }));
    const { incident, notices } = walk(refusals);
    expect(notices).toHaveLength(1);
    expect(incident.failures).toBe(1);
  });

  it.each([
    ["is accepted at once", 1],
    ["is accepted only at the third offer", 3],
  ])("tells of refusals in an incident already told at 2 failures, once, when the notice %s", (_, acceptedAtOffer) => {
    let incident: CronOwnerIncident = { failures: 2, successes: 0, notifiedAt: 2 };
    let offers = 0;
    for (let inARow = 1; inARow <= 10; inARow += 1) {
      const result = step({
        incident,
        errorKind: "agent-settings-unreadable",
        settingsUnreadable: { inARow },
      });
      incident = result.incident;
      if (result.notice) {
        offers += 1;
        if (offers === acceptedAtOffer) {
          incident = { ...incident, notifiedAt: result.notice.failureCount };
        }
      }
    }
    expect(offers).toBe(acceptedAtOffer);
    expect(incident).toMatchObject({ failures: 3, notifiedAt: 3 });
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

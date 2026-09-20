import { describe, expect, it } from "vitest";
import { decideCronOwnerNotice, formatCronOwnerNoticeText, nextOwnerNoticeStreak } from "./owner-notice.js";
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

describe("decideCronOwnerNotice", () => {
  it("reports the first failure of a streak", () => {
    const notice = decideCronOwnerNotice({
      job: makeJob(),
      status: "error",
      error: "provider returned 500",
      runAtMs: RUN_AT_MS,
      streak: 1,
    });
    expect(notice).toMatchObject({ outcome: "failed", consecutiveErrors: 1, jobId: "1667be77" });
    expect(notice?.error).toBe("provider returned 500");
  });

  it("names the ceiling a timed-out run hit", () => {
    const notice = decideCronOwnerNotice({
      job: makeJob(),
      status: "error",
      errorKind: "timeout",
      error: "cron: job execution timed out",
      runAtMs: RUN_AT_MS,
      streak: 1,
    });
    expect(notice).toMatchObject({ outcome: "timed-out", timeoutSeconds: 600 });
    expect(formatCronOwnerNoticeText(notice!)).toContain("600s ceiling");
  });

  it("separates a dead delivery path from the run failing", () => {
    const notice = decideCronOwnerNotice({
      job: makeJob({ delivery: { mode: "announce", channel: "telegram", to: "19098680" } }),
      status: "error",
      errorKind: "delivery-target",
      error: "Channel is required when multiple channels are configured",
      runAtMs: RUN_AT_MS,
      streak: 1,
    });
    expect(notice?.outcome).toBe("delivery-failed");
    expect(formatCronOwnerNoticeText(notice!)).toContain("nowhere to deliver it");
  });

  it("says nothing for a cancelled or skipped run", () => {
    // An operator cancel is recorded as "skipped" on purpose, so it must not
    // read as a failure: they stopped it themselves.
    expect(
      decideCronOwnerNotice({
        job: makeJob(),
        status: "skipped",
        error: "cron: run cancelled (schedule removed)",
        runAtMs: RUN_AT_MS,
        streak: 0,
      }),
    ).toBeNull();
    expect(
      decideCronOwnerNotice({
        job: makeJob(),
        status: "skipped",
        error: "main job requires non-empty systemEvent text",
        runAtMs: RUN_AT_MS,
        streak: 0,
        lastNoticeStreak: 2,
      }),
    ).toBeNull();
  });

  it("doubles the threshold instead of speaking on every run", () => {
    const job = makeJob();
    // Runs 1, 2, 4 and 8 are reported; 3, 5, 6 and 7 are the same news again.
    const reported: number[] = [];
    let lastNoticeStreak: number | undefined;
    for (let streak = 1; streak <= 8; streak++) {
      const notice = decideCronOwnerNotice({
        job,
        status: "error",
        errorKind: "timeout",
        runAtMs: RUN_AT_MS,
        streak,
        lastNoticeStreak,
      });
      if (notice) {
        reported.push(streak);
        lastNoticeStreak = notice.consecutiveErrors;
      }
    }
    expect(reported).toEqual([1, 2, 4, 8]);
    expect(nextOwnerNoticeStreak(8)).toBe(16);
    expect(nextOwnerNoticeStreak(undefined)).toBe(1);
  });

  it("closes a reported streak with one recovery line", () => {
    const notice = decideCronOwnerNotice({
      job: makeJob(),
      status: "ok",
      runAtMs: RUN_AT_MS,
      streak: 3,
      lastNoticeStreak: 2,
    });
    expect(notice).toMatchObject({ outcome: "recovered", consecutiveErrors: 3 });
    expect(formatCronOwnerNoticeText(notice!)).toContain("working again");
  });

  it("stays quiet about a success nobody was warned about", () => {
    expect(decideCronOwnerNotice({ job: makeJob(), status: "ok", runAtMs: RUN_AT_MS, streak: 0 })).toBeNull();
  });

  it("honours failureAlert: false as the owner opting out", () => {
    expect(
      decideCronOwnerNotice({
        job: makeJob({ failureAlert: false }),
        status: "error",
        errorKind: "timeout",
        runAtMs: RUN_AT_MS,
        streak: 1,
      }),
    ).toBeNull();
  });

  it("carries what the owner needs and none of the run's output", () => {
    const notice = decideCronOwnerNotice({
      job: makeJob(),
      status: "error",
      errorKind: "timeout",
      error: "cron: job execution timed out",
      runAtMs: RUN_AT_MS,
      streak: 2,
    });
    const text = formatCronOwnerNoticeText(notice!);
    expect(text).toContain('"Morning triage"');
    expect(text).toContain("1667be77");
    expect(text).toContain("2 runs in a row");
    expect(text).toContain("2026-09-20T06:00:00.000Z");
    expect(text).toContain("/cron/1667be77");
    expect(text).toContain("do not quote the task's output");
  });
});

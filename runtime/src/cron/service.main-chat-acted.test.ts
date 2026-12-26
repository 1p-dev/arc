/**
 * A one-time job in a main chat that wakes the chat at once: when that wake fails after the chat's turn had already
 * used a tool that can change things, the job is not run again; it stops and its owner is told once. A wake that
 * failed before doing anything still retries.
 */
import { describe, expect, it, vi } from "vitest";
import type { SentryRunResult } from "../infra/sentry-wake.js";
import type { CronOwnerNotice } from "./owner-notice.js";
import {
  noopLogger,
  setupCronIssueRegressionFixtures,
  writeCronJobs,
} from "./service.issue-regressions.test-helpers.js";
import { createCronServiceState } from "./service/state.js";
import { onTimer } from "./service/timer.js";
import type { CronJob } from "./types.js";

const SCHEDULED_AT = Date.parse("2026-02-06T10:00:00.000Z");

function mainChatJob(id: string): CronJob {
  return {
    id,
    name: "Send invoices",
    enabled: true,
    createdAtMs: SCHEDULED_AT - 86_400_000,
    updatedAtMs: SCHEDULED_AT - 86_400_000,
    schedule: { kind: "at", at: new Date(SCHEDULED_AT).toISOString() },
    sessionTarget: "main",
    wakeMode: "now",
    payload: { kind: "systemEvent", text: "Send the invoices" },
    state: { nextRunAtMs: SCHEDULED_AT },
  };
}

describe("a one-time main-chat job whose wake fails", () => {
  const { makeStorePath } = setupCronIssueRegressionFixtures();

  async function runTwice(job: CronJob, wakes: SentryRunResult[], actsLive: boolean[] = []) {
    const store = makeStorePath();
    await writeCronJobs(store.storePath, [job]);
    let now = SCHEDULED_AT;
    const notices: CronOwnerNotice[] = [];
    const runSentryOnce = vi.fn(async (opts?: { onActed?: () => void }) => {
      const next = wakes.shift() ?? { status: "ran" as const, durationMs: 1 };
      // A wake given as acting marks the task live, as the real wake does at its turn's first acting call.
      if (actsLive.shift() === true) {
        opts?.onActed?.();
      }
      return next;
    });
    const state = createCronServiceState({
      cronEnabled: true,
      storePath: store.storePath,
      log: noopLogger,
      nowMs: () => now,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runSentryOnce,
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      notifyCronJobOwner: async ({ notice }) => {
        notices.push(notice);
        return "accepted";
      },
    });
    await onTimer(state);
    now = SCHEDULED_AT + 3_600_000;
    await onTimer(state);
    return { runSentryOnce, notices, stored: state.store?.jobs.find((entry) => entry.id === job.id) };
  }

  it("after the chat's turn acted, is not woken again: it stops and its owner is told once", async () => {
    const { runSentryOnce, notices, stored } = await runTwice(mainChatJob("main-acted"), [
      { status: "failed", reason: "429 rate limit exceeded", acted: true },
    ]);
    expect(runSentryOnce).toHaveBeenCalledTimes(1);
    expect(stored?.enabled).toBe(false);
    expect(stored?.state.stoppedAfterActing).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ jobId: "main-acted", acted: true, mainChat: true });
  });

  it("control: a wake that failed before doing anything still retries", async () => {
    const { runSentryOnce, stored } = await runTwice(mainChatJob("main-did-nothing"), [
      { status: "failed", reason: "429 rate limit exceeded" },
    ]);
    expect(runSentryOnce).toHaveBeenCalledTimes(2);
    expect(stored?.state.lastStatus).toBe("ok");
    expect(stored?.state.stoppedAfterActing).toBeUndefined();
  });

  it("a wake that marked the task as its turn acted is not woken again, though its failure says nothing more", async () => {
    const { runSentryOnce, notices, stored } = await runTwice(
      mainChatJob("main-acted-live"),
      [{ status: "failed", reason: "429 rate limit exceeded" }],
      [true],
    );
    expect(runSentryOnce).toHaveBeenCalledTimes(1);
    expect(stored?.state.stoppedAfterActing).toBe(true);
    expect(notices.filter((notice) => notice.acted)).toHaveLength(1);
  });
});

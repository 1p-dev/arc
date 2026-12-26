/**
 * A scheduled job whose agent's harness settings cannot be read is not run and not given up: it is tried again after a
 * backoff and runs once, when they can be read. The database is a real one, made unreadable by a directory in its place.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import type { CronChatPost } from "./chat-delivery.js";
import { type CronOwnerNotice, formatCronOwnerNoticeText } from "./owner-notice.js";
import {
  createIsolatedRegressionJob,
  noopLogger,
  setupCronIssueRegressionFixtures,
  writeCronJobs,
} from "./service.issue-regressions.test-helpers.js";
import { run, start, stop } from "./service/ops.js";
import { createCronServiceState } from "./service/state.js";
import { onTimer } from "./service/timer.js";
import type { CronJob } from "./types.js";

type Deps = Parameters<typeof createCronServiceState>[0];
type RunnerParams = Parameters<NonNullable<Deps["runIsolatedAgentJob"]>>[0];

const DUE = Date.parse("2026-02-06T10:00:00.000Z");
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

const DAILY: CronJob["schedule"] = { kind: "cron", expr: "0 10 * * *", tz: "UTC", staggerMs: 0 };

function makeJob(id: string, extra: Partial<CronJob> = {}): CronJob {
  return {
    ...createIsolatedRegressionJob({
      id,
      name: "Send invoices",
      scheduledAt: DUE,
      schedule: { kind: "at", at: new Date(DUE).toISOString() },
      payload: { kind: "agentTurn", message: "send the invoices" },
      state: { nextRunAtMs: DUE },
    }),
    agentId: "main",
    delivery: { mode: "none" },
    ...extra,
  };
}

describe("a scheduled job whose agent's settings cannot be read", () => {
  const { makeStorePath } = setupCronIssueRegressionFixtures();
  let dir = "";
  let now = DUE;

  const settingsUnreadable = () => setPlayerOneDbPathForTests(path.join(dir, "not-a-database"));
  const settingsReadable = () => setPlayerOneDbPathForTests(path.join(dir, "1p.db"));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-settings-unreadable-"));
    fs.mkdirSync(path.join(dir, "not-a-database"));
    now = DUE;
  });

  afterEach(() => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function schedulerFor(job: CronJob, deps: Partial<Deps> = {}) {
    const { storePath } = makeStorePath();
    await writeCronJobs(storePath, [job]);
    const runner = vi.fn(async (_params: RunnerParams) => ({ status: "ok" as const, summary: "sent" }));
    const notices: CronOwnerNotice[] = [];
    /** A scheduler on the same stored jobs: a second one is what a restart starts. */
    const open = () =>
      createCronServiceState({
        cronEnabled: true,
        storePath,
        log: noopLogger,
        nowMs: () => now,
        enqueueSystemEvent: vi.fn(),
        requestSentryNow: vi.fn(),
        runIsolatedAgentJob: runner,
        notifyCronJobOwner: async ({ notice }) => {
          notices.push(notice);
          return "accepted";
        },
        ...deps,
      });
    const stored = () => {
      const file = JSON.parse(fs.readFileSync(storePath, "utf-8")) as { jobs: CronJob[] };
      return file.jobs.find((entry) => entry.id === job.id);
    };
    return { open, runner, notices, stored };
  }

  it.each([
    ["one-time", makeJob("one-time")],
    ["repeating", makeJob("repeating", { schedule: DAILY })],
  ])("keeps a %s job, waits longer between tries, and runs it once when they can be read", async (_, job) => {
    const { open, runner, notices, stored } = await schedulerFor(job);
    const state = open();
    settingsUnreadable();
    for (const wait of [30 * SECOND, MINUTE, 5 * MINUTE, 5 * MINUTE]) {
      await onTimer(state);
      expect(stored()?.enabled).toBe(true);
      expect(stored()?.state.nextRunAtMs).toBe(now + wait);
      now += wait - 1;
      await onTimer(state);
      expect(stored()?.state.nextRunAtMs).toBe(now + 1);
      now += 1;
    }
    expect(runner).not.toHaveBeenCalled();
    expect(notices).toHaveLength(1);

    settingsReadable();
    await onTimer(state);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(stored()?.state.lastStatus).toBe("ok");
    expect(stored()?.state.settingsUnreadableCount).toBeUndefined();
    now += 60 * MINUTE;
    await onTimer(state);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(stored()?.state.nextRunAtMs).toBe(job.schedule.kind === "at" ? undefined : DUE + DAY);
    stop(state);
  });

  it("tells the owner why, in plain words", async () => {
    const { open, notices, stored } = await schedulerFor(makeJob("told-why"));
    const state = open();
    settingsUnreadable();
    await onTimer(state);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ settingsUnreadable: true, runAtMs: DUE });
    expect(notices[0]?.reason).toBeUndefined();
    const text = formatCronOwnerNoticeText(notices[0]);
    expect(text).toContain("did not run because Arc could not read the settings of the agent it runs on");
    expect(stored()?.state.lastError).toBe("Arc couldn't read main's settings, so the task did not run.");
    stop(state);
  });

  it("offers the notice again at the next try when the chat could not take it, and then no more", async () => {
    const offered: CronOwnerNotice[] = [];
    const { open } = await schedulerFor(makeJob("notice-refused"), {
      notifyCronJobOwner: async ({ notice }) => {
        offered.push(notice);
        if (offered.length === 1) {
          throw new Error("the queue cannot be read");
        }
        return "accepted";
      },
    });
    const state = open();
    settingsUnreadable();
    for (const wait of [30 * SECOND, MINUTE, 5 * MINUTE, 5 * MINUTE]) {
      await onTimer(state);
      await vi.advanceTimersByTimeAsync(0);
      now += wait;
    }
    expect(offered).toHaveLength(2);
    stop(state);
  });

  it("tells the owner once of a job whose earlier failures were already told", async () => {
    const job = makeJob("already-failing", { schedule: DAILY });
    job.state = { ...job.state, ownerIncidentFailures: 2, ownerIncidentNotifiedAt: 2, consecutiveErrors: 2 };
    const { open, notices } = await schedulerFor(job);
    const state = open();
    settingsUnreadable();
    for (const wait of [30 * SECOND, MINUTE, 5 * MINUTE, 5 * MINUTE]) {
      await onTimer(state);
      await vi.advanceTimersByTimeAsync(0);
      now += wait;
    }
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ settingsUnreadable: true, failureCount: 3 });
    stop(state);
  });

  it("names every offer of a stretch by its first refusal, and the next stretch by its own", async () => {
    const offered: CronOwnerNotice[] = [];
    const { open } = await schedulerFor(makeJob("one-stretch", { schedule: DAILY }), {
      notifyCronJobOwner: async ({ notice }) => {
        offered.push(notice);
        return "dropped";
      },
    });
    const state = open();
    settingsUnreadable();
    for (const wait of [30 * SECOND, MINUTE, 5 * MINUTE]) {
      await onTimer(state);
      now += wait;
    }
    expect(offered.map((notice) => notice.runAtMs)).toEqual([DUE, DUE, DUE]);
    settingsReadable();
    await onTimer(state);
    settingsUnreadable();
    now = DUE + DAY;
    await onTimer(state);
    expect(offered.at(-1)?.runAtMs).toBe(DUE + DAY);
    stop(state);
  });

  it("raises a failure alert at the first refusal only, however long the tries go on", async () => {
    const sendCronFailureAlert = vi.fn(async () => {});
    const { open } = await schedulerFor(makeJob("alerted"), {
      cronConfig: { failureAlert: { enabled: true, after: 1, cooldownMs: 0 } },
      sendCronFailureAlert,
    });
    const state = open();
    settingsUnreadable();
    for (const wait of [30 * SECOND, MINUTE, 5 * MINUTE, 5 * MINUTE]) {
      await onTimer(state);
      now += wait;
    }
    expect(sendCronFailureAlert).toHaveBeenCalledTimes(1);
    stop(state);
  });

  it.each([
    ["one-time", makeJob("restart-one-time")],
    ["repeating", makeJob("restart-repeating", { schedule: DAILY })],
  ])("keeps a %s job's wait across a restart, and runs it once over several restarts", async (_, job) => {
    const { open, runner, stored } = await schedulerFor(job);
    settingsUnreadable();
    const first = open();
    await onTimer(first);
    stop(first);

    // Readable again, and restarted before the wait is over: the wait stands.
    settingsReadable();
    now = DUE + 10 * SECOND;
    const second = open();
    await start(second);
    stop(second);
    expect(runner).not.toHaveBeenCalled();
    expect(stored()?.state.nextRunAtMs).toBe(DUE + 30 * SECOND);

    // Restarted after it: the job runs, once.
    now = DUE + MINUTE;
    const third = open();
    await start(third);
    stop(third);
    expect(runner).toHaveBeenCalledTimes(1);

    now = DUE + 10 * MINUTE;
    const fourth = open();
    await start(fourth);
    await onTimer(fourth);
    stop(fourth);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("does not bring a try forward at a restart for a time that passed during the wait", async () => {
    const everyMinute: CronJob["schedule"] = { kind: "cron", expr: "* * * * *", tz: "UTC", staggerMs: 0 };
    const { open, runner, stored } = await schedulerFor(makeJob("every-minute", { schedule: everyMinute }));
    settingsUnreadable();
    const first = open();
    for (const wait of [30 * SECOND, MINUTE, 0]) {
      await onTimer(first);
      now += wait;
    }
    stop(first);
    const nextTry = stored()?.state.nextRunAtMs;
    expect(nextTry).toBe(now + 5 * MINUTE);

    settingsReadable();
    now += 2 * MINUTE;
    const second = open();
    await start(second);
    stop(second);
    expect(runner).not.toHaveBeenCalled();
    expect(stored()?.state.nextRunAtMs).toBe(nextTry);
  });

  it("does not run a job again that acted once it could run and then failed, nor after a restart", async () => {
    const { open, runner, notices, stored } = await schedulerFor(makeJob("acts-once"));
    runner.mockImplementation(async (params: RunnerParams) => {
      params.onActed?.();
      return { status: "error", error: "429 rate limit exceeded" } as never;
    });
    const state = open();
    settingsUnreadable();
    await onTimer(state);
    settingsReadable();
    now += 30 * SECOND;
    await onTimer(state);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(stored()?.state.stoppedAfterActing).toBe(true);
    expect(notices.at(-1)?.acted).toBe(true);
    stop(state);

    settingsUnreadable();
    now += 60 * MINUTE;
    const restarted = open();
    await start(restarted);
    settingsReadable();
    now += 60 * MINUTE;
    await onTimer(restarted);
    stop(restarted);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(stored()?.enabled).toBe(false);
  });

  it("settles a job cut short after it acted, instead of trying it again, when a restart finds them unreadable", async () => {
    const job = makeJob("cut-short", { state: { nextRunAtMs: DUE, runningAtMs: DUE, actedAtMs: DUE + SECOND } });
    const { open, runner, stored } = await schedulerFor(job);
    settingsUnreadable();
    now = DUE + MINUTE;
    const state = open();
    await start(state);
    settingsReadable();
    now += 60 * MINUTE;
    await onTimer(state);
    stop(state);
    expect(runner).not.toHaveBeenCalled();
    expect(stored()?.state.stoppedAfterActing).toBe(true);
  });

  it("delivers a chat timer once, after the settings can be read", async () => {
    const deliverSessionInput = vi.fn(async () => "accepted" as const);
    const timer = makeJob("chat-timer", {
      sessionKey: "agent:main:main",
      sessionTarget: "session:agent:main:main",
      payload: { kind: "sessionInput", systemMessage: "check", uiMessage: "Checking", maxRuns: 1 },
    });
    const { open } = await schedulerFor(timer, { deliverSessionInput });
    const state = open();
    settingsUnreadable();
    await onTimer(state);
    expect(deliverSessionInput).not.toHaveBeenCalled();
    settingsReadable();
    now += 30 * SECOND;
    await onTimer(state);
    now += 60 * MINUTE;
    await onTimer(state);
    expect(deliverSessionInput).toHaveBeenCalledTimes(1);
    stop(state);
  });

  it("leaves a one-time job all its retries for a run that fails", async () => {
    const { open, runner, stored } = await schedulerFor(makeJob("keeps-retries"));
    runner.mockImplementation(async () => ({ status: "error", error: "429 rate limit exceeded" }) as never);
    const state = open();
    settingsUnreadable();
    for (const wait of [30 * SECOND, MINUTE, 5 * MINUTE, 5 * MINUTE]) {
      await onTimer(state);
      now += wait;
    }
    settingsReadable();
    for (let tick = 0; tick < 6; tick += 1) {
      await onTimer(state);
      now += 60 * MINUTE;
    }
    // The first run and its three retries.
    expect(runner).toHaveBeenCalledTimes(4);
    expect(stored()?.enabled).toBe(false);
    stop(state);
  });

  it.each([
    ["one-time", makeJob("by-hand-one-time")],
    ["repeating", makeJob("by-hand-repeating", { schedule: DAILY })],
  ])('drops the waiting try of a %s job that a "Run now" ran meanwhile', async (_, job) => {
    const { open, runner } = await schedulerFor(job);
    const state = open();
    settingsUnreadable();
    await onTimer(state);
    settingsReadable();
    now += 10 * SECOND;
    await run(state, job.id, "force");
    expect(runner).toHaveBeenCalledTimes(1);
    now += 60 * MINUTE;
    await onTimer(state);
    stop(state);
    const restarted = open();
    await start(restarted);
    stop(restarted);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('leaves the planned time of a job alone when a "Run now" is refused', async () => {
    const { open, runner, stored } = await schedulerFor(makeJob("run-now-early"));
    now = DUE - 60 * MINUTE;
    const state = open();
    settingsUnreadable();
    await run(state, "run-now-early", "force");
    expect(stored()?.state.nextRunAtMs).toBe(DUE);
    settingsReadable();
    now = DUE;
    await onTimer(state);
    expect(runner).toHaveBeenCalledTimes(1);
    stop(state);
  });

  it('keeps a switched-off job off when a "Run now" is refused', async () => {
    const { open, runner, notices, stored } = await schedulerFor(makeJob("off", { enabled: false, state: {} }));
    const state = open();
    settingsUnreadable();
    await run(state, "off", "force");
    settingsReadable();
    now += 60 * MINUTE;
    await onTimer(state);
    expect(runner).not.toHaveBeenCalled();
    expect(stored()?.enabled).toBe(false);
    expect(notices).toHaveLength(1);
    stop(state);
  });

  it("posts into a task's chat at the first refusal and not at every try", async () => {
    const posts: CronChatPost[] = [];
    const job = makeJob("chat-task", { delivery: { mode: "chat", sessionKey: "agent:main:aa:its-chat" } });
    const { open } = await schedulerFor(job, {
      postCronResultToChat: ({ post }) => {
        posts.push(post);
        return { status: "posted" };
      },
    });
    const state = open();
    settingsUnreadable();
    for (const wait of [30 * SECOND, MINUTE, 5 * MINUTE]) {
      await onTimer(state);
      now += wait;
    }
    expect(posts.map((post) => post.text)).toEqual([
      "\"Send invoices\" did not run: Arc couldn't read its agent's settings.",
    ]);
    settingsReadable();
    await onTimer(state);
    expect(posts.map((post) => post.text).slice(1)).toEqual(["sent"]);
    stop(state);
  });

  it("control: a read-only agent's refusal is lasting: a one-time job is switched off at once", async () => {
    settingsReadable();
    await setAgentHarness({ ...defaultAgentHarnessRow("ro-coder", "claude"), readOnly: true });
    const { open, runner, notices, stored } = await schedulerFor(makeJob("read-only", { agentId: "ro-coder" }));
    const state = open();
    await onTimer(state);
    expect(stored()?.enabled).toBe(false);
    expect(stored()?.state.nextRunAtMs).toBeUndefined();
    expect(notices[0]?.readOnlyAgent?.agentId).toBe("ro-coder");
    expect(notices[0]?.settingsUnreadable).toBeUndefined();
    now += 60 * MINUTE;
    await onTimer(state);
    expect(runner).not.toHaveBeenCalled();
    stop(state);
  });

  it("control: settings that were read and name a harness Arc does not run are a lasting refusal", async () => {
    settingsReadable();
    await setAgentHarness(defaultAgentHarnessRow("old-coder", "claude"));
    getPlayerOneDb().prepare("UPDATE agent_harness SET harness = 'retired' WHERE agent_id = ?").run("old-coder");
    const { open, runner, stored } = await schedulerFor(makeJob("retired", { agentId: "old-coder" }));
    const state = open();
    await onTimer(state);
    expect(stored()?.enabled).toBe(false);
    expect(runner).not.toHaveBeenCalled();
    stop(state);
  });
});

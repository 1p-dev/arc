/**
 * Timers set in sandboxed agents' chats before the operator took `timer` off
 * the jail (2026-10-20) are dropped when the cron service starts, before its
 * missed-job catch-up can run one; every other job is kept.
 */
import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { CronService } from "../../cron/service.js";
import { setupCronServiceSuite, writeCronStoreSnapshot } from "../../cron/service.test-harness.js";
import type { CronJob } from "../../cron/types.js";
import { JAILED_AGENT_TIMER_DROP_REASON, jailedAgentTimerDropReason } from "./jailed-timers.js";

const BASE_TIME_ISO = "2026-10-20T09:00:00.000Z";
const NOW = Date.parse(BASE_TIME_ISO);
const { logger, makeStorePath } = setupCronServiceSuite({
  prefix: "jailed-timers-",
  baseTimeIso: BASE_TIME_ISO,
});

const isJailed = (agentId: string) => agentId === "shopbot";

/** A timer as the timer tool sets one: a session callback bound to its chat. */
function timer(id: string, agentId: string, sessionKey: string, nextRunAtMs: number): CronJob {
  return {
    id,
    name: `Timer: ${id}`,
    agentId,
    sessionKey,
    enabled: true,
    createdAtMs: NOW - 3_600_000,
    updatedAtMs: NOW - 3_600_000,
    schedule: { kind: "at", at: new Date(nextRunAtMs).toISOString() },
    sessionTarget: `session:${sessionKey}`,
    wakeMode: "now",
    payload: { kind: "sessionInput", systemMessage: "remind them", uiMessage: "Reminder", maxRuns: 1 },
    delivery: { mode: "none" },
    failureAlert: false,
    state: { nextRunAtMs },
  };
}

/** A scheduled task the operator made for the jailed agent: an agent turn, not a timer. */
function scheduledTask(id: string, agentId: string, nextRunAtMs: number): CronJob {
  return {
    id,
    name: "Morning summary",
    agentId,
    enabled: true,
    createdAtMs: NOW - 3_600_000,
    updatedAtMs: NOW - 3_600_000,
    schedule: { kind: "every", everyMs: 86_400_000, anchorMs: nextRunAtMs },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "summarise yesterday" },
    delivery: { mode: "none" },
    state: { nextRunAtMs },
  };
}

describe("which jobs are a jailed agent's timers", () => {
  it("names a session callback whose agent, or whose chat's agent, is jailed", () => {
    expect(jailedAgentTimerDropReason(timer("t1", "shopbot", "agent:shopbot:telegram:direct:1", NOW), isJailed)).toBe(
      JAILED_AGENT_TIMER_DROP_REASON,
    );
    // The job's own agent field missing or naming another agent: the chat it
    // wakes still decides.
    const unowned = { ...timer("t2", "shopbot", "agent:shopbot:telegram:direct:1", NOW), agentId: undefined };
    expect(jailedAgentTimerDropReason(unowned, isJailed)).toBe(JAILED_AGENT_TIMER_DROP_REASON);
    const byTarget = { ...unowned, sessionKey: undefined };
    expect(jailedAgentTimerDropReason(byTarget, isJailed)).toBe(JAILED_AGENT_TIMER_DROP_REASON);
  });

  it("keeps an ordinary agent's timer and a jailed agent's scheduled task", () => {
    expect(jailedAgentTimerDropReason(timer("t3", "scout", "agent:scout:main", NOW), isJailed)).toBeUndefined();
    expect(jailedAgentTimerDropReason(scheduledTask("s1", "shopbot", NOW), isJailed)).toBeUndefined();
  });
});

describe("the cron service drops them when it starts", () => {
  it("removes an overdue jailed timer before the catch-up runs it, and keeps every other job", async () => {
    const { storePath } = await makeStorePath();
    const overdue = NOW - 60_000;
    await writeCronStoreSnapshot({
      storePath,
      jobs: [
        timer("jailed-overdue", "shopbot", "agent:shopbot:telegram:direct:4711", overdue),
        timer("jailed-later", "shopbot", "agent:shopbot:telegram:direct:4712", NOW + 30 * 86_400_000),
        timer("ordinary", "scout", "agent:scout:main", NOW + 60_000),
        scheduledTask("operator-task", "shopbot", NOW + 3_600_000),
      ],
    });
    const deliverSessionInput = vi.fn(async () => "accepted" as const);
    const cron = new CronService({
      storePath,
      cronEnabled: true,
      log: logger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      deliverSessionInput,
      dropOnStart: (job) => jailedAgentTimerDropReason(job, isJailed),
    });
    try {
      await cron.start();
      const ids = (await cron.list({ includeDisabled: true })).map((job) => job.id).toSorted();
      expect(ids).toEqual(["operator-task", "ordinary"]);
      // The overdue one never ran on the way out.
      expect(deliverSessionInput).not.toHaveBeenCalled();
      // And the store on disk agrees, so a restart does not bring them back.
      const stored = JSON.parse(await fs.readFile(storePath, "utf-8")) as { jobs: CronJob[] };
      expect(stored.jobs.map((job) => job.id).toSorted()).toEqual(["operator-task", "ordinary"]);
      // The log names the jobs and the reason, never what the timer would have said.
      const lines = JSON.stringify(logger.info.mock.calls);
      expect(lines).toContain("jailed-overdue");
      expect(lines).not.toContain("remind them");
    } finally {
      cron.stop();
    }
  });

  it("keeps a job whose verdict throws", async () => {
    const { storePath } = await makeStorePath();
    await writeCronStoreSnapshot({
      storePath,
      jobs: [timer("kept", "shopbot", "agent:shopbot:telegram:direct:1", NOW + 60_000)],
    });
    const cron = new CronService({
      storePath,
      cronEnabled: true,
      log: logger,
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      dropOnStart: () => {
        throw new Error("registry unreadable");
      },
    });
    try {
      await cron.start();
      expect((await cron.list({ includeDisabled: true })).map((job) => job.id)).toEqual(["kept"]);
    } finally {
      cron.stop();
    }
  });
});

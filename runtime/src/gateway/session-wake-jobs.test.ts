import { describe, expect, it } from "vitest";
import type { CronJob, CronJobCreate, CronJobPatch } from "../cron/types.js";
import { removeSessionWakes, takeOverSessionWakes, type WakeJobs } from "./session-wake-jobs.js";

/**
 * The scheduler's side of a take-over (Frank, 2026-11-17): a halt keeps each
 * wake it removes, and the session that takes the halted one's position over
 * has them again, those still to come set, those passed told, and a holder
 * that ended without a halt has its live wakes moved. A job a person asked for
 * is never touched. The scheduler here is a stand-in that keeps its jobs.
 */

const OLD = "agent:worker:subagent:a2a-old";
const NEW = "agent:worker:subagent:a2a-new";
const NOW = Date.UTC(2026, 10, 17, 9, 0, 0);

const job = (id: string, over: Partial<CronJob> = {}): CronJob =>
  ({
    id,
    agentId: "worker",
    sessionKey: OLD,
    name: `Timer: ${id}`,
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "at", at: new Date(NOW + 60_000).toISOString() },
    sessionTarget: `session:${OLD}`,
    wakeMode: "now",
    payload: { kind: "sessionInput", systemMessage: `Do ${id}.`, uiMessage: id, maxRuns: 1 },
    state: { nextRunAtMs: NOW + 60_000 },
    ...over,
  }) as CronJob;

/** An operator's reminder in the old holder's chat: a person asked for it, so it is never a wake. */
const OPERATORS = job("operators", { createdBy: { provider: "telegram", senderId: "42" } });

function scheduler(
  jobs: CronJob[],
  options: {
    refuseAdd?: (input: CronJobCreate) => boolean;
    refuseUpdate?: boolean;
    listFails?: boolean;
    gone?: string[];
  } = {},
) {
  const added: CronJobCreate[] = [];
  const updated: Array<{ id: string; patch: CronJobPatch }> = [];
  const removed: string[] = [];
  const cron: WakeJobs = {
    list: async () => {
      if (options.listFails) {
        throw new Error("cron store is locked");
      }
      return jobs;
    },
    add: async (input) => {
      if (options.refuseAdd?.(input)) {
        throw new Error("cron: schedule cannot fire");
      }
      added.push(input);
      return input;
    },
    update: async (id, patch) => {
      if (options.refuseUpdate) {
        throw new Error("cron: job changed");
      }
      updated.push({ id, patch });
      return patch;
    },
    remove: async (id) => {
      removed.push(id);
      return { removed: !options.gone?.includes(id) };
    },
  };
  return { cron, added, updated, removed };
}

describe("removeSessionWakes: a halt keeps each wake it removes", () => {
  it("removes the session's own wakes, keeping each as it can be set again, and never an operator's job", async () => {
    const { cron, removed } = scheduler([]);
    const result = await removeSessionWakes(cron, [job("deadline"), OPERATORS, job("other", { sessionKey: NEW })], OLD);

    expect(result.wakes).toEqual(["deadline"]);
    expect(removed).toEqual(["deadline"]);
    expect(result.removed).toEqual([expect.objectContaining({ dueAtMs: NOW + 60_000 })]);
    expect(result.removed[0]?.job).toMatchObject({
      name: "Timer: deadline",
      payload: { systemMessage: "Do deadline." },
    });
  });
});

describe("takeOverSessionWakes: the new session has the old holder's wakes", () => {
  it("sets again those its halt removed that are still to come, and tells those that passed", async () => {
    const { cron, added } = scheduler([]);
    const { removed } = await removeSessionWakes(
      scheduler([]).cron,
      [
        job("deadline"),
        job("missed", {
          schedule: { kind: "at", at: new Date(NOW - 1).toISOString() },
          state: { nextRunAtMs: NOW - 1 },
        }),
      ],
      OLD,
    );

    const done = await takeOverSessionWakes(cron, { fromKey: OLD, toKey: NEW, halted: removed, nowMs: NOW });

    expect(done.set.map((wake) => wake.job.name)).toEqual(["Timer: deadline"]);
    expect(done.passed.map((wake) => wake.job.name)).toEqual(["Timer: missed"]);
    expect(added).toEqual([
      expect.objectContaining({ sessionKey: NEW, sessionTarget: `session:${NEW}`, name: "Timer: deadline" }),
    ]);
  });

  it("moves the live wakes of a holder that ended without a halt, and leaves an operator's job where it is", async () => {
    const { cron, updated, added } = scheduler([job("live"), OPERATORS]);
    const done = await takeOverSessionWakes(cron, { fromKey: OLD, toKey: NEW, halted: [], nowMs: NOW });

    expect(updated).toEqual([
      { id: "live", patch: { sessionKey: NEW, sessionTarget: `session:${NEW}`, agentId: "worker" } },
    ]);
    expect(done.rebound.map((wake) => wake.job.name)).toEqual(["Timer: live"]);
    expect(added).toEqual([]);
  });

  it("names a wake the scheduler refuses, and still sets the others", async () => {
    const { cron, added } = scheduler([], { refuseAdd: (input) => input.name === "Timer: refused" });
    const { removed } = await removeSessionWakes(scheduler([]).cron, [job("refused"), job("kept")], OLD);

    const done = await takeOverSessionWakes(cron, { fromKey: OLD, toKey: NEW, halted: removed, nowMs: NOW });

    expect(done.failed.map((wake) => wake.job.name)).toEqual(["Timer: refused"]);
    expect(added.map((input) => input.name)).toEqual(["Timer: kept"]);
  });

  it("with nothing to pass on, does nothing", async () => {
    const { cron, added, updated } = scheduler([OPERATORS]);

    expect(await takeOverSessionWakes(cron, { fromKey: OLD, toKey: NEW, halted: [], nowMs: NOW })).toEqual({
      set: [],
      rebound: [],
      passed: [],
      failed: [],
      stuck: [],
    });
    expect(added).toEqual([]);
    expect(updated).toEqual([]);
  });

  // Review of the take-over's wakes, finding 1: for a replacement of another agent.
  it("sets a wake again on the new session's agent when the old holder's agent ran it", async () => {
    const { cron, added } = scheduler([]);
    const { removed } = await removeSessionWakes(scheduler([]).cron, [job("deadline")], OLD);
    const WRITER = "agent:writer:subagent:a2a-new";

    await takeOverSessionWakes(cron, { fromKey: OLD, toKey: WRITER, halted: removed, nowMs: NOW });

    expect(added).toEqual([
      expect.objectContaining({ sessionKey: WRITER, sessionTarget: `session:${WRITER}`, agentId: "writer" }),
    ]);
  });

  it("names a live wake it could not move as still the old holder's, never as set for the new one", async () => {
    const { cron } = scheduler([job("live")], { refuseUpdate: true });
    const done = await takeOverSessionWakes(cron, { fromKey: OLD, toKey: NEW, halted: [], nowMs: NOW });

    expect(done.stuck.map((wake) => wake.job.name)).toEqual(["Timer: live"]);
    expect(done.rebound).toEqual([]);
  });

  it("says when the old holder's live wakes could not be read", async () => {
    const { cron } = scheduler([], { listFails: true });

    expect(await takeOverSessionWakes(cron, { fromKey: OLD, toKey: NEW, halted: [], nowMs: NOW })).toMatchObject({
      liveUnread: true,
    });
  });

  it("moves no disabled wake: a one-shot that failed for good would not fire anyway", async () => {
    const { cron, updated } = scheduler([job("dead", { enabled: false })]);
    await takeOverSessionWakes(cron, { fromKey: OLD, toKey: NEW, halted: [], nowMs: NOW });

    expect(updated).toEqual([]);
  });
});

// Review of the take-over's wakes, finding 2: the job list is read once for a
// whole halt, so a one-shot can fire and go before its session's turn.
describe("removeSessionWakes: only what it really removed", () => {
  it("keeps no record of a wake the scheduler no longer had, nor of a disabled one", async () => {
    const { cron, removed } = scheduler([], { gone: ["fired"] });
    const result = await removeSessionWakes(cron, [job("fired"), job("dead", { enabled: false }), job("kept")], OLD);

    expect(removed).toEqual(["fired", "dead", "kept"]);
    expect(result.removed.map((wake) => wake.job.name)).toEqual(["Timer: kept"]);
  });
});

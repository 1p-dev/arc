/**
 * A job parked on a dirty terminal board says so once (0.3.230 shakedown,
 * abnormality 7).
 *
 * The tick re-reads a parked job every 30 s until the operator acts, and every
 * pass used to log `evt=job-dirty-terminal` at warn (fifteen lines in six and
 * a half minutes) and rewrite `needsOperatorAt`, so job_status showed the
 * parking time moving while the one bubble carried the first tick's time. The
 * parking is now warned once, stamped once, and reminded at info no more than
 * hourly. Built on a real orchestration database so the stamp round-trips
 * through the store the way the loop sees it, and on a real tagged logger so
 * the dedup window is the one in production, not a spy.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import {
  findOpenOperatorEntryByDedupeKey,
  getOperatorRequest,
  markOperatorNoticesRead,
} from "../../channels/operator/registry.js";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import type { Job, Run, Task } from "../../orchestration/types.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { getJob, saveJob } from "../store/jobs.js";
import { listMessages } from "../store/mailbox.js";
import { saveRuns } from "../store/runs.js";
import { saveTasks } from "../store/tasks.js";
import { checkJob } from "./health-check.js";
import { jobInboxDedupeKey } from "./job-inbox-entry.js";
import { DIRTY_TERMINAL_REMINDER_MS, POLL_INTERVAL_MS } from "./timings.js";
import type { SubagentRun } from "./timings.js";

const JOB_ID = "job-00d0d60f";
const RUN_ID = "run-c6";
const TASK_ID = "task-c6-fail";
const T0 = new Date("2026-09-13T11:19:49.000Z");
const OLD = "2026-09-13T11:10:00.000Z";

function makeJob(): Job {
  return {
    id: JOB_ID,
    title: "Shakedown 1112 C6",
    description: "One task that fails.",
    status: "active",
    createdAt: OLD,
    updatedAt: OLD,
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [RUN_ID],
    createdBySession: "agent:main:webchat:shake230drv2",
  } as Job;
}

function makeRun(): Run {
  return {
    id: RUN_ID,
    jobId: JOB_ID,
    instruction: "Fail the task",
    createdAt: OLD,
    status: "done",
    tasks: [TASK_ID],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: "agent:coordinator:subagent:job-00d0d60f-run-c6",
  };
}

function makeFailedTask(): Task {
  return {
    id: TASK_ID,
    jobId: JOB_ID,
    runId: RUN_ID,
    title: "fail on purpose",
    description: "",
    status: "failed",
    assignedTo: "general",
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: OLD,
    claimedAt: OLD,
    completedAt: OLD,
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
  };
}

type Sink = Mock<(message: string) => void>;
type Base = { info: Sink; warn: Sink; error: Sink };

function makeBase(): Base {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function dirtyLines(spy: Sink): string[] {
  return spy.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("evt=job-dirty-terminal"));
}

async function seed(): Promise<void> {
  await saveJob(makeJob());
  await saveRuns(JOB_ID, [makeRun()]);
  await saveTasks(JOB_ID, [makeFailedTask()]);
}

/** One orchestrator pass over the stored row, the way the loop takes it. */
async function tick(log: ReturnType<typeof createTaggedLogger>, subagentRun: Mock<SubagentRun>): Promise<Job> {
  const job = (await getJob(JOB_ID))!;
  await checkJob(job, log, subagentRun);
  return (await getJob(JOB_ID))!;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "health-check-dirty-terminal-"));
  setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("a job parked on a dirty terminal board", () => {
  it("is warned, alerted, bubbled and stamped once, however many ticks re-read it", async () => {
    await seed();
    const base = makeBase();
    const log = createTaggedLogger(base, "orch");
    const subagentRun = vi.fn<SubagentRun>(async () => ({ runId: "bubble" }));

    const first = await tick(log, subagentRun);
    expect(first.orchestrator?.needsOperatorAt).toBe(T0.toISOString());
    expect(first.orchestrator?.operatorBubbleAt).toBe(T0.toISOString());
    expect(dirtyLines(base.warn)).toHaveLength(1);
    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect((await listMessages(JOB_ID)).filter((m) => m.toAgentId === "operator")).toHaveLength(1);

    // The review alert is posted as a pending ask so reading it keeps it in Waiting until the job is acted on.
    const open = findOpenOperatorEntryByDedupeKey(jobInboxDedupeKey(JOB_ID));
    expect(open?.kind).toBe("waiting");
    const entry = open ? getOperatorRequest(open.id) : undefined;
    expect(entry).toMatchObject({
      status: "pending",
      unread: true,
      action: { kind: "open_path", path: `/jobs/${JOB_ID}` },
    });
    markOperatorNoticesRead([open!.id]);
    const afterRead = getOperatorRequest(open!.id);
    expect(afterRead).toMatchObject({ status: "pending" });
    expect(afterRead?.unread).toBeUndefined();

    for (let pass = 1; pass <= 12; pass += 1) {
      vi.setSystemTime(new Date(T0.getTime() + pass * POLL_INTERVAL_MS));
      const later = await tick(log, subagentRun);
      // The parking time is when it was parked, not the latest pass.
      expect(later.orchestrator?.needsOperatorAt).toBe(T0.toISOString());
      expect(later.updatedAt).toBe(first.updatedAt);
    }
    expect(dirtyLines(base.warn)).toHaveLength(1);
    expect(dirtyLines(base.info)).toHaveLength(0);
    expect(subagentRun).toHaveBeenCalledTimes(1);
    expect((await listMessages(JOB_ID)).filter((m) => m.toAgentId === "operator")).toHaveLength(1);
  });

  it("reminds at info once an hour after that, and never at warn again", async () => {
    await seed();
    const base = makeBase();
    const log = createTaggedLogger(base, "orch");
    const subagentRun = vi.fn<SubagentRun>(async () => ({ runId: "bubble" }));
    await tick(log, subagentRun);

    // Just short of the hour: still nothing.
    vi.setSystemTime(new Date(T0.getTime() + DIRTY_TERMINAL_REMINDER_MS - POLL_INTERVAL_MS));
    await tick(log, subagentRun);
    expect(dirtyLines(base.info)).toHaveLength(0);

    // The hour: one info line, naming the parking time.
    vi.setSystemTime(new Date(T0.getTime() + DIRTY_TERMINAL_REMINDER_MS));
    await tick(log, subagentRun);
    expect(dirtyLines(base.info)).toHaveLength(1);
    expect(dirtyLines(base.info)[0]).toContain(`parkedAt=${T0.toISOString()}`);
    expect(dirtyLines(base.info)[0]).toContain("lvl=info");

    // Ticks inside the next hour add nothing; the next hour adds one more.
    for (let pass = 1; pass <= 4; pass += 1) {
      vi.setSystemTime(new Date(T0.getTime() + DIRTY_TERMINAL_REMINDER_MS + pass * POLL_INTERVAL_MS));
      await tick(log, subagentRun);
    }
    expect(dirtyLines(base.info)).toHaveLength(1);
    vi.setSystemTime(new Date(T0.getTime() + 2 * DIRTY_TERMINAL_REMINDER_MS + POLL_INTERVAL_MS));
    await tick(log, subagentRun);
    expect(dirtyLines(base.info)).toHaveLength(2);

    expect(dirtyLines(base.warn)).toHaveLength(1);
    expect(subagentRun).toHaveBeenCalledTimes(1);
  });

  it("retries the bubble on a later tick when the first could not be delivered, still without a second warning", async () => {
    await seed();
    const base = makeBase();
    const log = createTaggedLogger(base, "orch");
    const subagentRun = vi
      .fn<SubagentRun>()
      .mockRejectedValueOnce(new Error("gateway busy"))
      .mockResolvedValue({ runId: "bubble" });

    const first = await tick(log, subagentRun);
    expect(first.orchestrator?.needsOperatorAt).toBe(T0.toISOString());
    expect(first.orchestrator?.operatorBubbleAt).toBeUndefined();

    vi.setSystemTime(new Date(T0.getTime() + POLL_INTERVAL_MS));
    const second = await tick(log, subagentRun);
    expect(subagentRun).toHaveBeenCalledTimes(2);
    expect(second.orchestrator?.operatorBubbleAt).toBe(new Date(T0.getTime() + POLL_INTERVAL_MS).toISOString());
    expect(second.orchestrator?.needsOperatorAt).toBe(T0.toISOString());
    expect(dirtyLines(base.warn)).toHaveLength(1);
  });
  // 0.3.231 delta read, abnormality A3: the warning fired 0 times on mai and on
  // the tenant, for the whole life of a parked job. `run_complete` stamps
  // `needsOperatorAt` itself when the board closes dirty, so the tick that
  // followed was never the pass that parked the job, and a warning keyed on
  // "this pass parked it" had no path to the log at all.
  it("warns once for a parking run_complete stamped before the first tick", async () => {
    const parkedAt = new Date(T0.getTime() - 5 * POLL_INTERVAL_MS).toISOString();
    await seed();
    const parked = (await getJob(JOB_ID))!;
    parked.orchestrator = {
      ...parked.orchestrator,
      needsOperatorAt: parkedAt,
      needsOperatorReason: "Job finished with failed runs or tasks; awaiting operator review.",
    };
    await saveJob(parked);

    const base = makeBase();
    const log = createTaggedLogger(base, "orch");
    const subagentRun = vi.fn<SubagentRun>(async () => ({ runId: "bubble" }));

    const first = await tick(log, subagentRun);
    expect(dirtyLines(base.warn)).toHaveLength(1);
    // run_complete's parking time is kept, and it is what the warning is keyed on.
    expect(first.orchestrator?.needsOperatorAt).toBe(parkedAt);
    expect(first.orchestrator?.dirtyTerminalWarnedAt).toBe(parkedAt);
    // The tray alert stays keyed on the stamp: run_complete posted its own
    // "Job needs review" row, so the orchestrator adds no second one.
    const trayAlerts = (await listMessages(JOB_ID)).filter((message) =>
      (message.subject ?? "").startsWith("Orchestrator alert"),
    );
    expect(trayAlerts).toHaveLength(0);

    for (let pass = 1; pass <= 6; pass += 1) {
      vi.setSystemTime(new Date(T0.getTime() + pass * POLL_INTERVAL_MS));
      const later = await tick(log, subagentRun);
      expect(later.orchestrator?.needsOperatorAt).toBe(parkedAt);
    }
    expect(dirtyLines(base.warn)).toHaveLength(1);
    expect(dirtyLines(base.info)).toHaveLength(0);
    expect(subagentRun).toHaveBeenCalledTimes(1);
  });

  it("warns again when the job is parked afresh, because the key is the parking time", async () => {
    await seed();
    const base = makeBase();
    const log = createTaggedLogger(base, "orch");
    const subagentRun = vi.fn<SubagentRun>(async () => ({ runId: "bubble" }));
    await tick(log, subagentRun);
    expect(dirtyLines(base.warn)).toHaveLength(1);

    // A resume clears the attention and the board fails again: a new parking
    // time, whatever the previous one left behind.
    const reparkedAt = new Date(T0.getTime() + 10 * POLL_INTERVAL_MS).toISOString();
    const stored = (await getJob(JOB_ID))!;
    stored.orchestrator = { ...stored.orchestrator, needsOperatorAt: reparkedAt };
    await saveJob(stored);

    vi.setSystemTime(new Date(T0.getTime() + 11 * POLL_INTERVAL_MS));
    const second = await tick(log, subagentRun);
    expect(dirtyLines(base.warn)).toHaveLength(2);
    expect(second.orchestrator?.dirtyTerminalWarnedAt).toBe(reparkedAt);
  });
});

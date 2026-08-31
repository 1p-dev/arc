import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import type { TaggedLogger } from "../../easyclaw/src/logging/tagged-log.js";
import { checkJob } from "../../easyclaw/src/jobs/orchestrator/orchestrator.js";
import { resumeTriggerStillApplies } from "../../easyclaw/src/jobs/orchestrator/reconciliation.js";
import { getJob, saveJob } from "../../easyclaw/src/jobs/store/jobs.js";
import { listMessages } from "../../easyclaw/src/jobs/store/mailbox.js";
import { saveRuns } from "../../easyclaw/src/jobs/store/runs.js";
import { saveTasks } from "../../easyclaw/src/jobs/store/tasks.js";
import type { Job, Run, Task } from "../../easyclaw/src/orchestration/types.js";

// The coordinator's transcript decides whether the orchestrator believes a
// session exists (zombie reaper) and whether it is mid-turn (liveness). Both
// matter here: issue #315's coordinator was alive and had spoken, which is
// exactly what puts it past the zombie reaper and into the blind spot.
const transcript = { ageMs: null as number | null };

// The operator gate: whilst a human is driving the coordinator directly, the
// watchdog must stand down and must NOT flag the job for attention, because
// there is no operator action outstanding -- they are already here.
const operator = { engaged: false, interrupted: false };

// The orchestrator is gateway code now and binds `transcriptAgeMs` from the
// module directly, so a double aimed at the seam is inert against it.
vi.mock("../../easyclaw/src/jobs/model/coordination-context.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../easyclaw/src/jobs/model/coordination-context.js")
  >("../../easyclaw/src/jobs/model/coordination-context.js");
  return { ...actual, transcriptAgeMs: () => transcript.ageMs };
});

vi.mock("../../easyclaw/src/sessions/operator-engagement.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../easyclaw/src/sessions/operator-engagement.js")
  >("../../easyclaw/src/sessions/operator-engagement.js");
  return {
    ...actual,
    isOperatorEngaged: () => operator.engaged,
    wasSessionInterruptedByOperator: () => operator.interrupted,
  };
});

const JOB_ID = "job-taskless-active-run";
const RUN_ID = "run-taskless-active-run";
const SESSION_KEY = "coordination:job-taskless-active-run";

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: JOB_ID,
    title: "Taskless active run",
    description: "A coordinator that planned but never created the first task.",
    status: "active",
    createdAt: minutesAgo(60),
    updatedAt: minutesAgo(60),
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [RUN_ID],
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: RUN_ID,
    jobId: JOB_ID,
    instruction: "Do the work",
    createdAt: minutesAgo(60),
    status: "active",
    tasks: [],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: SESSION_KEY,
    ...overrides,
  };
}

function makeTask(id: string, status: Task["status"], runId: string = RUN_ID): Task {
  return {
    id,
    jobId: JOB_ID,
    runId,
    title: id,
    description: id,
    status,
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: minutesAgo(5),
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
  };
}

function makeLogger(): TaggedLogger {
  return {
    info: vi.fn(),
    infoDedup: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as TaggedLogger;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orchestrator-taskless-run-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
  // Alive, but not mid-turn: the coordinator spoke, then ended its turn.
  transcript.ageMs = 30 * 60_000;
  operator.engaged = false;
  operator.interrupted = false;
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("taskless active run watchdog (#315)", () => {
  it("resumes a coordinator that produced a plan but no first task", async () => {
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.needsResume).toBe(true);
    expect(stored?.orchestrator?.needsResumeReason).toMatch(/job_request_input/);
  });

  // The gates below are what stop the watchdog interrupting the very turn it
  // is meant to rescue. They pass without the fix too -- their job is to fail
  // if the trigger is ever widened past the shape that actually stalls.
  it("leaves a coordinator alone whilst it is still within the planning window", async () => {
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun({ createdAt: minutesAgo(5) })]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    expect((await getJob(JOB_ID))?.orchestrator?.needsResume).not.toBe(true);
  });

  it("leaves a coordinator alone whilst its transcript shows it mid-turn", async () => {
    transcript.ageMs = 30_000;
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    expect((await getJob(JOB_ID))?.orchestrator?.needsResume).not.toBe(true);
  });

  it("does not fire once the run has a task of its own", async () => {
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, [makeTask("first-task", "pending")]);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.needsResumeReason ?? "").not.toMatch(/still has no tasks/);
  });

  it("keeps a job parked when it is already awaiting operator input", async () => {
    const job = makeJob({
      orchestrator: {
        // The record job_operator_input writes: a summary and the questions
        // list. `question` was never a field of it, so the cast was hiding a
        // fixture the orchestrator can never read back.
        pendingReview: {
          summary: "Which account should I bill this to?",
          questions: ["Which account should I bill this to?"],
          requestedAt: minutesAgo(45),
        },
      },
    });
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    expect((await getJob(JOB_ID))?.orchestrator?.needsResume).not.toBe(true);
  });

  it.each([
    ["engaged with", { engaged: true, interrupted: false }],
    ["interrupting", { engaged: false, interrupted: true }],
  ])("stands down without flagging whilst the operator is %s the coordinator", async (_label, state) => {
    operator.engaged = state.engaged;
    operator.interrupted = state.interrupted;
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.needsResume).not.toBe(true);
    // A flag raised here sticks on the job after it finishes, which is the
    // "finished job still showing Needs attention" defect.
    expect(stored?.orchestrator?.needsOperatorAt).toBeUndefined();
  });

  it("still fires when the run never recorded a coordinator session", async () => {
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun({ coordinatorSessionKey: undefined })]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    expect((await getJob(JOB_ID))?.orchestrator?.needsResume).toBe(true);
  });

  it("scopes emptiness to the run, not the whole job", async () => {
    // Run A finished a task moments ago, so it is inside the stale-run grace
    // and holds nothing in flight. Run B has produced nothing at all. A
    // job-wide task count would see run A's task and leave run B stalled.
    const OTHER_RUN = "run-taskless-active-run-b";
    const job = makeJob({ runs: [RUN_ID, OTHER_RUN] });
    await saveJob(job);
    await saveRuns(JOB_ID, [
      makeRun(),
      makeRun({ id: OTHER_RUN, coordinatorSessionKey: `${SESSION_KEY}-b` }),
    ]);
    await saveTasks(JOB_ID, [
      { ...makeTask("run-a-task", "done", RUN_ID), completedAt: new Date().toISOString() },
    ]);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.needsResume).toBe(true);
    expect(stored?.orchestrator?.needsResumeReason).toMatch(OTHER_RUN);
  });

  // Deliberate, and shared by every trigger: resumeTriggerStillApplies opens
  // with a job-wide hasInFlightTask check, so live work anywhere in the job
  // supersedes the nudge. Pinned so it is not "fixed" into a source of
  // duplicate coordinator turns whilst a worker is mid-task.
  it("yields to live work elsewhere in the job", async () => {
    const OTHER_RUN = "run-taskless-active-run-b";
    const job = makeJob({ runs: [RUN_ID, OTHER_RUN] });
    await saveJob(job);
    await saveRuns(JOB_ID, [
      makeRun(),
      makeRun({ id: OTHER_RUN, coordinatorSessionKey: `${SESSION_KEY}-b` }),
    ]);
    await saveTasks(JOB_ID, [
      { ...makeTask("run-a-task", "claimed", RUN_ID), claimedAt: new Date().toISOString() },
    ]);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    expect((await getJob(JOB_ID))?.orchestrator?.needsResume).not.toBe(true);
  });

  it("ignores a run that is no longer active", async () => {
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun({ status: "cancelled" })]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.needsResumeReason ?? "").not.toMatch(/still has no tasks/);
  });

  it("drops the nudge when the coordinator creates a task before it is dispatched", async () => {
    expect(
      resumeTriggerStillApplies({
        trigger: { kind: "taskless-active-run", runId: RUN_ID },
        tasks: [makeTask("first-task", "pending")],
        runs: [makeRun()],
        activities: [],
        now: Date.now(),
        idleThresholdMs: 2 * 60_000,
      }),
    ).toBe(false);
  });

  it("keeps the nudge whilst the run is still empty", async () => {
    expect(
      resumeTriggerStillApplies({
        trigger: { kind: "taskless-active-run", runId: RUN_ID },
        tasks: [],
        runs: [makeRun()],
        activities: [],
        now: Date.now(),
        idleThresholdMs: 2 * 60_000,
      }),
    ).toBe(true);
  });

  // #568. Both of these are about the fifteen minutes, from opposite ends: one
  // shortens them when the coordinator is already known to have stopped, the
  // other makes them legible afterwards. The reported case was a gateway
  // restart killing a coordinator on its first planning turn; the job read
  // `active` with no tasks, no activities and an empty orchestrator record for
  // fifteen minutes, then recovered with nothing on the trail to say it had.
  it("fires once the coordinator's transcript is stale past the liveness threshold, without waiting out the full grace", async () => {
    // Inside the 15-minute grace, and the coordinator has been silent for
    // longer than a turn takes. The session key carries the run id, so a
    // transcript this stale belongs to THIS run and is proof it stopped.
    transcript.ageMs = 6 * 60_000;
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun({ createdAt: minutesAgo(8) })]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.needsResume).toBe(true);
    expect(stored?.orchestrator?.needsResumeReason).toMatch(/still has no tasks/);
  });

  it("ignores a transcript older than the run itself, because it cannot belong to it", async () => {
    // The guard on the clause above. A transcript predating its own run is an
    // impossible reading -- the session key is run-scoped, so the coordinator
    // cannot have written before the run existed -- and it must not be treated
    // as evidence the run has stalled.
    transcript.ageMs = 30 * 60_000;
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun({ createdAt: minutesAgo(5) })]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    expect((await getJob(JOB_ID))?.orchestrator?.needsResume).not.toBe(true);
  });

  it("stands down whilst the job is waiting on provider capacity, rather than calling it dead", async () => {
    // The operator's question, answered in code. The capacity holds live in
    // resumeJob, which runs AFTER this branch has armed needsResume, so the
    // hold cannot stop the watchdog firing -- it can only refuse to spend it.
    // Without this gate a job queued for capacity gets a message saying its
    // coordinator stopped, when it is merely waiting.
    transcript.ageMs = 6 * 60_000;
    const job = makeJob({
      orchestrator: { waitingOnProviderUntil: new Date(Date.now() + 10 * 60_000).toISOString() },
    });
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun({ createdAt: minutesAgo(8) })]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.needsResume).not.toBe(true);
    expect(await listMessages(JOB_ID)).toHaveLength(0);
  });

  it("writes the notice once per run, not once per tick", async () => {
    // needsResume is a local initialised to false on every tick, not seeded
    // from the persisted flag, so an armed-but-unresumed job re-enters this
    // branch every 30 seconds. Setting a flag twice is idempotent; appending a
    // message twice is a trail that spams for as long as the resume is held.
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    // Disarm between passes, because `checkJob` returns early whilst a resume
    // is armed (orchestrator.ts:965-967) and would otherwise never re-enter the
    // branch -- which would make this test pass whether or not the notice
    // de-duplicates. This models the real cycle: a resume that produces no task
    // is reconciled away and the watchdog arms again on a later tick.
    const armed = (await getJob(JOB_ID)) ?? job;
    armed.orchestrator = { ...armed.orchestrator, needsResume: false };
    await saveJob(armed);

    await checkJob(armed, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    // `subject` is optional on a mailbox message, so the predicate guards it.
    // The loudness lives in the assertion below rather than here: a notice
    // written without a subject would fail the count, not slip past as a
    // non-match, which is what `?? ""` in the predicate would have done.
    const notices = (await listMessages(JOB_ID)).filter((m) => m.subject?.includes(RUN_ID) === true);
    expect(notices).toHaveLength(1);
  });

  it("says on the job's own record that it resumed a taskless run, and why", async () => {
    // The half the issue was actually about. The reason reaches the
    // coordinator as a resume prompt, which survives nowhere the operator
    // reads, so before this the only trace of a fifteen-minute stall and its
    // recovery was two internal fields and a log line.
    const job = makeJob();
    await saveJob(job);
    await saveRuns(JOB_ID, [makeRun()]);
    await saveTasks(JOB_ID, []);

    await checkJob(job, makeLogger(), vi.fn(async () => ({ runId: "unused" })));

    const messages = await listMessages(JOB_ID);
    const notice = messages.find((message) => message.subject?.includes(RUN_ID) === true);
    expect(notice).toBeDefined();
    expect(notice?.toAgentId).toBe("coordinator");
    expect(notice?.body).toMatch(/still has no tasks/);
    expect(notice?.body).toMatch(/job_request_input/);
  });
});

/**
 * The taskless-run watchdog asks the gateway's own record of the
 * coordinator's run before it guesses from the transcript's age (#577).
 *
 * On 2026-08-22 a gateway restart killed a coordinator on its first planning
 * turn. The gateway recorded the interruption within two seconds, and wrote
 * its notice into the dead session's transcript, which made the transcript
 * look fresh; the watchdog waited out its grace instead. The other way round,
 * a coordinator inside a long provider retry writes nothing and looked dead.
 * The records are stubbed here at the two readers the watchdog uses; their
 * real reads are pinned in coordinator-run-record.test.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import type { SessionRunRecord } from "../../gateway/active-runs.js";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import type { Job, Run } from "../../orchestration/types.js";
import { getJob, saveJob } from "../store/jobs.js";
import { listMessages } from "../store/mailbox.js";
import { saveRuns } from "../store/runs.js";
import { saveTasks } from "../store/tasks.js";
import { TASKLESS_RUN_RUNNING_SILENCE_CEILING_MS } from "./timings.js";
import type { SubagentRun } from "./timings.js";

const records = vi.hoisted(() => ({
  marker: null as SessionRunRecord | null,
  ended: null as { status: string; endedAt: number } | null,
  transcriptAgeMs: null as number | null,
}));

vi.mock("../../gateway/active-runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/active-runs.js")>()),
  readSessionRunRecord: () => records.marker,
}));
vi.mock("../model/coordination-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model/coordination-context.js")>()),
  sessionRunEnd: () => records.ended,
  transcriptAgeMs: () => records.transcriptAgeMs,
}));
vi.mock("../../sessions/operator-engagement.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/operator-engagement.js")>()),
  isOperatorEngaged: () => false,
  wasSessionInterruptedByOperator: () => false,
}));

const { checkJob } = await import("./health-check.js");

const JOB_ID = "job-0a577";
const RUN_ID = "run-1";
const T0 = new Date("2026-08-22T16:48:49.000Z");
const MINUTE = 60_000;

function makeJob(): Job {
  return {
    id: JOB_ID,
    title: "Plan and dispatch",
    description: "A job whose coordinator has not dispatched yet.",
    status: "active",
    createdAt: new Date(T0.getTime() - 60 * MINUTE).toISOString(),
    updatedAt: new Date(T0.getTime() - 60 * MINUTE).toISOString(),
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [RUN_ID],
    createdBySession: "agent:main:webchat:operator",
  } as Job;
}

function makeRun(ageMs: number): Run {
  return {
    id: RUN_ID,
    jobId: JOB_ID,
    instruction: "Plan the work",
    createdAt: new Date(T0.getTime() - ageMs).toISOString(),
    status: "active",
    tasks: [],
    dependsOn: [],
    order: 0,
    coordinatorSessionKey: `agent:coordinator:subagent:${JOB_ID}-${RUN_ID}`,
  };
}

/** One orchestrator pass over a job whose only run is `runAgeMs` old and has no tasks. */
async function tickTasklessRun(runAgeMs: number): Promise<{ job: Job; flagged: boolean }> {
  await saveJob(makeJob());
  await saveRuns(JOB_ID, [makeRun(runAgeMs)]);
  await saveTasks(JOB_ID, []);
  const log = createTaggedLogger({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }, "orch");
  await checkJob(
    (await getJob(JOB_ID))!,
    log,
    vi.fn<SubagentRun>(async () => ({ runId: "bubble" })),
  );
  const job = (await getJob(JOB_ID))!;
  const messages = await listMessages(JOB_ID);
  return {
    job,
    flagged: messages.some((message) => message.subject === `Auto-resumed: run ${RUN_ID} had no tasks`),
  };
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "health-check-taskless-record-"));
  setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  records.marker = null;
  records.ended = null;
  records.transcriptAgeMs = null;
});

afterEach(() => {
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("the taskless-run watchdog with the gateway's record", () => {
  it("flags a coordinator the gateway recorded as interrupted straight away, fresh transcript or not", async () => {
    // Two minutes into its first turn, the restart's notice written 2 s ago.
    records.marker = { state: "interrupted", interruptedAt: T0.getTime() - 2_000 };
    records.transcriptAgeMs = 2_000;

    const { job, flagged } = await tickTasklessRun(2 * MINUTE);

    expect(flagged).toBe(true);
    expect(job.orchestrator?.needsResume).toBe(true);
  });

  it("flags a coordinator whose run the session recorded as ended, without waiting out the grace", async () => {
    records.ended = { status: "done", endedAt: T0.getTime() - MINUTE };
    records.transcriptAgeMs = MINUTE;

    expect((await tickTasklessRun(3 * MINUTE)).flagged).toBe(true);
  });

  it("does not flag a coordinator the gateway has in flight, however long its transcript has been quiet", async () => {
    // Past the grace, silent for half an hour: inside a provider retry.
    records.marker = { state: "running", startedAt: T0.getTime() - 35 * MINUTE };
    records.transcriptAgeMs = 30 * MINUTE;

    const { job, flagged } = await tickTasklessRun(40 * MINUTE);

    expect(flagged).toBe(false);
    expect(job.orchestrator?.needsResume).toBeFalsy();
  });
});

describe("the taskless-run watchdog with a record it stops trusting", () => {
  it("flags a coordinator still marked in flight once its transcript is silent past the ceiling", async () => {
    // A turn hung inside the gateway: the marker stays, nothing is written.
    records.marker = { state: "running", startedAt: T0.getTime() - 60 * MINUTE };
    records.transcriptAgeMs = TASKLESS_RUN_RUNNING_SILENCE_CEILING_MS + MINUTE;

    expect((await tickTasklessRun(60 * MINUTE)).flagged).toBe(true);
  });
});

describe("the taskless-run watchdog with no record", () => {
  it("still flags a coordinator whose transcript went quiet", async () => {
    records.transcriptAgeMs = 6 * MINUTE;

    expect((await tickTasklessRun(10 * MINUTE)).flagged).toBe(true);
  });

  it("still defers to a fresh transcript, and to the grace", async () => {
    records.transcriptAgeMs = MINUTE;
    expect((await tickTasklessRun(20 * MINUTE)).flagged).toBe(false);

    records.transcriptAgeMs = 2 * MINUTE;
    expect((await tickTasklessRun(3 * MINUTE)).flagged).toBe(false);
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { scaleTestTimeout } from "../../../../test/helpers/timeout-scale.js";

/**
 * `worker_cancel` is the brake: the worker stops at once.
 *
 * Until 2026-11-11 it queued a "Stop work now" message behind the worker's
 * running turn, and on the dev host a cancelled worker kept working for 99
 * seconds, until that turn ended by itself. The operator ruled that a hard
 * abort stops; a stop an agent acts on in its own time is a message to it.
 *
 * Here a real worker turn runs in the embedded runner against a scripted
 * model (the test-harness provider, on loopback, no gateway), in the middle
 * of a real `exec` that would take two minutes. The tools are the core
 * install's own registrations, called with the context a run hands them, over
 * the real worker ledger, task board and session store.
 *
 * One stand-in: exec's memory admission, so a loaded runner cannot refuse the
 * sleep before it starts (test/helpers/exec-admission.ts). The worker's
 * prompt-config force-loads `exec` alongside the lean kernel (matching
 * `inbound-attachment-paths.harness.test.ts`), so the scripted worker calls
 * `exec` directly without sending every core tool schema into the 128k window.
 */

vi.mock("../../../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "worker-cancel-hard-stop-"));
const previousEnv = {
  HOME: process.env.HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_TEST_HARNESS_PROVIDER: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER,
  PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT,
};
const HARNESS_PORT = 17_000 + (process.pid % 900);
process.env.HOME = tempHome;
process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
delete process.env.PLAYER_ONE_CONFIG_PATH;
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT = String(HARNESS_PORT);
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

await import("../core-tools-install.js");
const { coreToolFactories } = await import("../../../plugins/core-registrations.js");
const { TEST_HARNESS_PROVIDER_ID } = await import("../../test-harness/catalog.js");
const { ensureTestHarnessServerStarted, stopTestHarnessServer, testHarnessServerState } =
  await import("../../test-harness/registry.js");
const { runEmbeddedPiAgent } = await import("../../pi-embedded-runner/run.js");
const { isEmbeddedPiRunActive } = await import("../../pi-embedded-runner/runs.js");
const { SessionStore } = await import("../../../config/sessions/session-store.js");
const { getSessionEntry } = await import("../../../config/sessions/store.js");
const { clearConfigCache, writeConfigFile } = await import("../../../config/config.js");
const { readSystemEntryType } = await import("../../../sessions/system-entry-reader.js");
const { isPidAlive } = await import("../../../shared/pid-alive.js");
const { findClaimedTasksForSession } = await import("../../../jobs/store/task-sessions.js");
const { getWorkerRunBySession, recordWorkerSpawn } = await import("../../../jobs/store/worker-ledger.js");
const { rearmJobForResume } = await import("../../../jobs/lifecycle/resume.js");
const { tellRevivedWorker } = await import("../../../jobs/lifecycle/worker-resume-notice.js");
const { closeOrchestrationDb, getOrchestrationDb } = await import("../../../player-one-db/orchestration-store.js");
const { installSilentExitReminderHook } =
  await import("../../../gateway/player-one-registrations/silent-exit-reminder.js");
const { clearAutoBumpPending } = await import("../../announce-suppression/auto-bump.js");
const { liftSessionHalt } = await import("../../../gateway/session-lifecycle-state.js");
const { registerSessionStopper } = await import("../../../gateway/session-run-stop.js");
const { getDefaultConfig, writePromptConfig } = await import("../../prompt-config/config.js");
const { LEAN_TOOL_KERNEL } = await import("../policy/lean-tool-kernel.js");
const { writeManagerStopNotice } = await import("../../../gateway/manager-stop-notice.js");

const AGENT_ID = "dev";
const JOB = "job-hard-stop";
const RUN = "run-hard-stop";
const COORDINATOR = `agent:${AGENT_ID}:subagent:hard-stop-coordinator`;
/** The operator's chat, which asks for the job's resume. */
const OPERATOR_CHAT = `agent:${AGENT_ID}:dashboard:hard-stop-operator-chat`;
const workspaceDir = path.join(tempHome, "workspace");
const agentDir = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const sessionsDir = path.join(agentDir, "sessions");
const storePath = path.join(sessionsDir, "sessions.json");
const CASE_BUDGET_MS = scaleTestTimeout(240_000);
/**
 * The setup pays the process's first turn, which loads every provider plugin
 * from source through jiti: 113 s of CPU alone on a 3.5-CPU runner, and about
 * 150 s on a loaded one.
 */
const SETUP_BUDGET_MS = scaleTestTimeout(300_000);
/** A cut run lets go in well under this; the turn it replaces took 99 seconds to end. */
const STOP_BUDGET_MS = scaleTestTimeout(10_000);
const config = {
  agents: { list: [{ id: AGENT_ID, default: true }], defaults: { workspace: workspaceDir } },
  tools: { exec: { host: "gateway", security: "full", ask: "off" } },
} as never;

type ToolResult = { content: Array<{ text: string }> };
type Tool = { execute: (id: string, params: Record<string, unknown>) => Promise<ToolResult> };

/** A tool exactly as the core install registers it, for the session calling it. */
function registeredTool(name: string, sessionKey: string): Tool {
  for (const factory of coreToolFactories()) {
    try {
      const tool = factory({ sessionKey, agentId: AGENT_ID, sandboxed: false, config } as never);
      if (tool && !Array.isArray(tool) && tool.name === name) {
        return tool as unknown as Tool;
      }
    } catch {
      // Another tool's factory that needs more than this context.
    }
  }
  throw new Error(`the core install registers no ${name} tool`);
}

function body(result: ToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(
  what: string,
  read: () => T | undefined,
  budgetMs: number,
  /** What to show beside a timeout, so a red run says why. */
  evidence: () => string = () => "",
): Promise<T> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const value = read();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}${evidence()}`);
    }
    await sleep(50);
  }
}

async function postScenario(sessionKey: string, steps: unknown[]): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${HARNESS_PORT}/control/scenarios/${encodeURIComponent(sessionKey)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ steps }),
  });
  expect(response.ok).toBe(true);
}

type Session = { sessionKey: string; sessionId: string; sessionFile: string };
type Worker = Session & { taskId: string };

/** One turn of the worker's session in the embedded runner, as the harness tests run one. */
function runWorkerTurn(worker: Session, runId: string, abortSignal?: AbortSignal) {
  return runEmbeddedPiAgent({
    sessionId: worker.sessionId,
    sessionKey: worker.sessionKey,
    agentId: AGENT_ID,
    sessionFile: worker.sessionFile,
    workspaceDir,
    agentDir,
    config,
    provider: TEST_HARNESS_PROVIDER_ID,
    model: "chat-128k",
    prompt: "Do the task.",
    // A worker's task comes from its coordinator, never from a person: an
    // undeclared prompt would read as the operator driving the worker.
    // Production `task_spawn_worker` carries the spawning operator turn's origin
    // via `turnProvenanceStamp` (`task-spawn-worker.ts`).
    inputProvenance: {
      kind: "inter_session",
      sourceSessionKey: COORDINATOR,
      sourceTool: "task_spawn_worker",
      origin: "operator",
    },
    timeoutMs: scaleTestTimeout(180_000),
    runId,
    abortSignal,
  });
}

/** The tools the model was offered and the end of the transcript, for a run that did not get where it should. */
function runEvidence(worker: Worker): string {
  const captures = testHarnessServerState()?.getCaptures(worker.sessionKey) ?? [];
  const offered = ((captures[0]?.body as { tools?: Array<{ function?: { name?: string } }> } | undefined)?.tools ?? [])
    .map((tool) => tool.function?.name)
    .join(",");
  const transcript = fs.existsSync(worker.sessionFile) ? fs.readFileSync(worker.sessionFile, "utf8").slice(-1_500) : "";
  return `\nrequests: ${captures.length}\ntools offered: ${offered}\ntranscript tail: ${transcript}`;
}

/** A subagent session of the coordinator's, with no task. */
async function arrangeSession(name: string): Promise<Session> {
  const sessionKey = `agent:${AGENT_ID}:subagent:${name}`;
  const sessionId = `00000000-0000-4000-8000-${Buffer.from(name).toString("hex").slice(0, 12).padEnd(12, "0")}`;
  const sessionFile = path.join(sessionsDir, `${sessionId}.jsonl`);
  await SessionStore.upsert(storePath, sessionKey, {
    sessionId,
    sessionFile,
    updatedAt: Date.now(),
    spawnedBy: COORDINATOR,
  });
  return { sessionKey, sessionId, sessionFile };
}

/** A worker session with a claimed task, as `task_spawn_worker` leaves them. */
async function arrangeWorker(name: string): Promise<Worker> {
  const { sessionKey, sessionId, sessionFile } = await arrangeSession(name);
  const taskId = `task-${name}`;
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO tasks (id, jobId, runId, title, description, status, assignedTo, createdBy, createdAt, claimedAt, sessionKey)
       VALUES (?, ?, ?, 'do the thing', 'desc', 'claimed', 'worker', 'coordinator', ?, ?, ?)`,
    )
    .run(taskId, JOB, RUN, now, now, sessionKey);
  recordWorkerSpawn({ jobId: JOB, runId: RUN, taskId, agentId: AGENT_ID, workerSessionKey: sessionKey });
  return { sessionKey, sessionId, sessionFile, taskId };
}

/** The typed system entries of one kind in a transcript, as their text. */
function entriesOf(sessionFile: string, type: string): string[] {
  if (!fs.existsSync(sessionFile)) {
    return [];
  }
  return fs
    .readFileSync(sessionFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string; message?: { content?: unknown } })
    .filter((entry) => entry.type === "message" && readSystemEntryType(entry.message) === type)
    .map((entry) => JSON.stringify(entry.message?.content ?? ""));
}

const STOP_AND_RESUME_ENTRIES = new Set(["manager-stop", "worker-cancelled", "worker-resumed"]);

/** The stop and resume entries in a transcript, by kind, oldest first: what the worker has been told. */
function stopTrail(sessionFile: string): string[] {
  return fs
    .readFileSync(sessionFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string; message?: unknown })
    .map((entry) => (entry.type === "message" ? readSystemEntryType(entry.message) : undefined))
    .filter((type): type is string => typeof type === "string" && STOP_AND_RESUME_ENTRIES.has(type));
}

/** The silent-exit reminder as the gateway installs it, with every message it sends collected. */
function installReminder(
  sent: Array<{ sessionKey: string; message: string }>,
): (event: { targetSessionKey: string; runId: string; outcome: string }) => void {
  let onSubagentEnded: ((event: unknown) => void) | undefined;
  installSilentExitReminderHook({
    on: (_name: string, handler: (event: unknown) => void) => {
      onSubagentEnded = handler;
    },
    logger: { info: vi.fn(), warn: vi.fn() },
    runtime: {
      subagent: {
        run: async (params: { sessionKey: string; message: string }) => {
          sent.push({ sessionKey: params.sessionKey, message: params.message });
          return { runId: "reminder-run" };
        },
      },
    },
  } as never);
  if (!onSubagentEnded) {
    throw new Error("the reminder did not register for subagent_ended");
  }
  return onSubagentEnded;
}

/** The reminder is sent from a `setImmediate`; let it and its promise settle. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

describe("worker_cancel stops the worker at once", () => {
  let releaseStopper: (() => void) | undefined;

  beforeAll(async () => {
    // The halt's own notice is the gateway's to write, and no gateway runs
    // here: its writer is registered as `server.impl.ts` registers it, so a
    // halted worker's transcript holds both stop entries, as on a live host.
    // The gateway's run records and wake scheduler have nothing in this test.
    releaseStopper = registerSessionStopper({
      stopRuns: () => [],
      cancelHarnessTurn: () => false,
      quiet: async () => ({ wakes: [], queuedInputs: 0 }),
      recordStop: async (notice) => {
        void writeManagerStopNotice(notice);
      },
    });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });
    clearConfigCache();
    await writeConfigFile(config);
    clearConfigCache();
    const workerConfig = getDefaultConfig("worker");
    await writePromptConfig(workspaceDir, {
      ...workerConfig,
      tools: { hinted: [], ...workerConfig.tools, forceLoaded: [...LEAN_TOOL_KERNEL, "exec"] },
    });
    if (!ensureTestHarnessServerStarted()) {
      throw new Error("the test harness provider did not start");
    }
    const now = new Date().toISOString();
    const db = getOrchestrationDb();
    db.prepare(
      `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt)
       VALUES (?, 'job', 'desc', 'active', ?, ?)`,
    ).run(JOB, now, now);
    db.prepare(
      `INSERT INTO runs (id, jobId, instruction, createdAt, status, "order", coordinatorSessionKey)
       VALUES (?, ?, 'go', ?, 'active', 0, ?)`,
    ).run(RUN, JOB, now, COORDINATOR);

    // One turn of a session that is no worker, so the cases do not pay the
    // process's cold start. Its model resolution loads every provider plugin
    // from source, and that took 70 to 150 s on the runners, all of it before
    // the first request. Inside the first case it ran out the wait for the
    // worker's command on loaded runners ("requests: 0", 17 Nov); every later
    // turn reuses the loaded plugins and reaches the model in under a second.
    const warmUp = await arrangeSession("warm-up");
    await postScenario(warmUp.sessionKey, [{ type: "text", text: "warm" }]);
    const warmed = await runWorkerTurn(warmUp, "worker-cancel-warm-up-run");
    expect(warmed.meta.error ?? null).toBeNull();
    expect(testHarnessServerState()?.getCaptures(warmUp.sessionKey)).toHaveLength(1);
  }, SETUP_BUDGET_MS);

  afterAll(async () => {
    releaseStopper?.();
    await stopTestHarnessServer();
    closeOrchestrationDb();
    fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }, CASE_BUDGET_MS);

  it(
    "cuts a worker in the middle of a long tool call, keeps its session, and tells it why without a new turn",
    async () => {
      const worker = await arrangeWorker("mid-tool-worker");
      const pidFile = path.join(tempHome, "sleeper.pid");
      await postScenario(worker.sessionKey, [
        // yieldMs keeps the call in the foreground for the whole sleep; by default exec
        // hands a command still running after ten seconds to the background and returns.
        {
          type: "tool_call",
          name: "exec",
          arguments: { command: `echo $$ > ${pidFile}; exec sleep 120`, yieldMs: 120_000 },
        },
        // Reached only by a worker that was left to finish its turn.
        { type: "text", text: "carried on after the cancel" },
      ]);

      let endedAt: number | undefined;
      let runOutcome = "still running";
      // A red case must not leave its run going: the next case's turn waits
      // behind it on the run lane, and its command sleeps for two minutes.
      const leftRunning = new AbortController();
      onTestFinished(() => {
        leftRunning.abort();
      });
      const run = runWorkerTurn(worker, "worker-cancel-hard-stop-run", leftRunning.signal).then(
        (result) => {
          endedAt = Date.now();
          runOutcome = result.meta.error ? `ended with ${JSON.stringify(result.meta.error)}` : "ended";
        },
        (error: unknown) => {
          endedAt = Date.now();
          runOutcome = `threw ${String(error)}`;
        },
      );

      // The worker is inside its tool call: the command is running.
      const sleeperPid = await waitFor(
        "the worker's command to start",
        () => {
          const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8").trim()) : Number.NaN;
          if (Number.isInteger(pid) && pid > 0) {
            return pid;
          }
          if (endedAt !== undefined) {
            throw new Error(`the worker's run ${runOutcome} before its command started${runEvidence(worker)}`);
          }
          return undefined;
        },
        scaleTestTimeout(120_000),
        () => `\nrun: ${runOutcome}${runEvidence(worker)}`,
      );
      expect(isPidAlive(sleeperPid)).toBe(true);
      expect(isEmbeddedPiRunActive(worker.sessionId)).toBe(true);
      expect(endedAt).toBeUndefined();

      const cancelledAt = Date.now();
      const cancelled = body(
        await registeredTool("worker_cancel", COORDINATOR).execute("call-cancel", {
          workerSessionKey: worker.sessionKey,
          reason: "the plan changed",
        }),
      );

      // What the result says happened.
      expect(cancelled).toMatchObject({
        status: "ok",
        cancelled: true,
        termination: "aborted",
        controlMode: "hard_abort",
        worker: { workerSessionKey: worker.sessionKey, status: "cancelled", resumable: true },
      });
      expect(cancelled).not.toHaveProperty("stopError");
      expect(cancelled).not.toHaveProperty("stopMessageRunId");
      expect(["recorded", "queued"]).toContain(cancelled.workerNotice);

      // The run ends now, not when its two-minute command would have.
      await Promise.race([run, sleep(STOP_BUDGET_MS)]);
      expect(endedAt, `the worker's run ended after the cancel${runEvidence(worker)}`).toBeDefined();
      expect((endedAt ?? Number.POSITIVE_INFINITY) - cancelledAt).toBeLessThan(STOP_BUDGET_MS);
      await waitFor("the worker's command to end", () => (isPidAlive(sleeperPid) ? undefined : true), STOP_BUDGET_MS);
      expect(isEmbeddedPiRunActive(worker.sessionId)).toBe(false);

      // The session is kept: its row, its transcript, and the claim for the
      // coordinator to reassign. The row says who put the brake on.
      expect(getSessionEntry(storePath, worker.sessionKey)).toMatchObject({
        sessionId: worker.sessionId,
        haltedBy: COORDINATOR,
      });
      expect(fs.existsSync(worker.sessionFile)).toBe(true);
      expect(getWorkerRunBySession(worker.sessionKey)?.status).toBe("cancelled");
      expect(findClaimedTasksForSession(worker.sessionKey)).toHaveLength(1);

      // It is told why, in its transcript, by an entry that starts no turn.
      const notices = await waitFor(
        "the cancellation notice",
        () => {
          const found = entriesOf(worker.sessionFile, "worker-cancelled");
          return found.length > 0 ? found : undefined;
        },
        STOP_BUDGET_MS,
        () => runEvidence(worker),
      );
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("the plan changed");
      expect(notices[0]).toContain(COORDINATOR);
      expect(notices[0]).toContain(worker.taskId);
      expect(notices[0]).toContain("stopped at once");

      // A late close from the stopped worker is refused.
      const late = body(
        await registeredTool("task_complete", worker.sessionKey).execute("call-late", {
          taskId: worker.taskId,
          jobId: JOB,
          result: "finished anyway",
        }),
      );
      expect(late).toMatchObject({ error: "worker_cancelled" });
      expect(findClaimedTasksForSession(worker.sessionKey)).toHaveLength(1);

      // No silent-exit reminder follows the stopped run's end.
      const reminded: Array<{ sessionKey: string; message: string }> = [];
      const endRun = installReminder(reminded);
      endRun({ targetSessionKey: worker.sessionKey, runId: "worker-cancel-hard-stop-run", outcome: "killed" });
      await settle();
      expect(reminded).toEqual([]);

      // Nothing woke it: the model was asked once, for the tool call, and never again.
      await sleep(500);
      expect(isEmbeddedPiRunActive(worker.sessionId)).toBe(false);
      expect(testHarnessServerState()?.getCaptures(worker.sessionKey)).toHaveLength(1);
      expect(fs.readFileSync(worker.sessionFile, "utf8")).not.toContain("carried on after the cancel");

      // The stop is in the transcript as two entries, the halt's and the
      // cancel's, and nothing says it is over. The halt's names one session
      // as the one that resumes the worker.
      expect(stopTrail(worker.sessionFile)).toEqual(["manager-stop", "worker-cancelled"]);
      expect(entriesOf(worker.sessionFile, "manager-stop")[0]).toContain("resumes you");
      const refusedLog = body(
        await registeredTool("task_log", worker.sessionKey).execute("call-log-stopped", {
          taskId: worker.taskId,
          jobId: JOB,
          message: "still here",
        }),
      );
      expect(refusedLog).toMatchObject({ error: "worker_cancelled" });

      // The job's resume brings the worker back: the rules behind `job_resume`
      // and the job page's Resume, with no coordinator turn dispatched. It
      // revives the ledger row and lifts the halt the cancel put on the
      // session, which nothing else would lift before the coordinator's own
      // next message to it.
      expect(getSessionEntry(storePath, worker.sessionKey)?.haltedAt).toEqual(expect.any(Number));
      const resumed = await rearmJobForResume({ jobId: JOB, reason: "carry on", callerSessionKey: OPERATOR_CHAT });
      expect(resumed).toMatchObject({ status: "ok", revived: { workerSessionKeys: [worker.sessionKey] } });
      expect((resumed as { revived?: { workersNotTold?: string[] } }).revived?.workersNotTold).toBeUndefined();
      expect(getWorkerRunBySession(worker.sessionKey)?.status).toBe("running");
      const revivedRow = getSessionEntry(storePath, worker.sessionKey);
      expect(revivedRow?.sessionId).toBe(worker.sessionId);
      expect(revivedRow?.haltedAt).toBeUndefined();
      expect(revivedRow?.haltedBy).toBeUndefined();

      // And it tells the worker so, in the transcript the stop was written
      // to, after the stop. On the dev host (2026-11-11) the resume wrote
      // nothing: the transcript still ended on the two stop entries, and the
      // revived worker refused its coordinator's "carry on".
      expect(stopTrail(worker.sessionFile)).toEqual(["manager-stop", "worker-cancelled", "worker-resumed"]);
      const resumedNotices = entriesOf(worker.sessionFile, "worker-resumed");
      expect(resumedNotices).toHaveLength(1);
      // Who resumed it is the chat that asked, not the coordinator and not whoever the halt named.
      expect(resumedNotices[0]).toContain(`${OPERATOR_CHAT} resumed the job`);
      expect(resumedNotices[0]).not.toContain(COORDINATOR);
      expect(resumedNotices[0]).toContain("carry on");
      expect(resumedNotices[0]).toContain(JOB);
      expect(resumedNotices[0]).toContain(`Task ${worker.taskId} is still claimed by you`);
      expect(resumedNotices[0]).toContain("task_complete, task_fail, task_drop and task_log take your calls again");
      // The entry starts no turn: the model has still been asked once.
      await sleep(300);
      expect(isEmbeddedPiRunActive(worker.sessionId)).toBe(false);
      expect(testHarnessServerState()?.getCaptures(worker.sessionKey)).toHaveLength(1);

      // What it says is true: the task tools take the worker's calls again.
      const acceptedLog = body(
        await registeredTool("task_log", worker.sessionKey).execute("call-log-resumed", {
          taskId: worker.taskId,
          jobId: JOB,
          message: "back on it",
        }),
      );
      expect(acceptedLog).toMatchObject({ logged: true });

      // The coordinator's message is what starts the worker again, and the
      // model then reads the stop and, after it, that the stop is over.
      await postScenario(worker.sessionKey, [{ type: "text", text: "picking the task back up" }]);
      await runWorkerTurn(worker, "worker-after-resume-run");
      const captures = testHarnessServerState()?.getCaptures(worker.sessionKey) ?? [];
      expect(captures).toHaveLength(2);
      const asked = JSON.stringify(captures[1]?.body ?? "");
      const cancelShown = asked.indexOf("was cancelled by");
      const resumeShown = asked.indexOf("resumed the job");
      expect(cancelShown).toBeGreaterThan(-1);
      expect(resumeShown).toBeGreaterThan(cancelShown);

      // That turn ended with the task still claimed, so the reminder is due
      // now, and only now: it comes after the entry that ended the stop, and
      // the calls it asks for are ones the worker can make.
      expect(reminded).toEqual([]);
      endRun({ targetSessionKey: worker.sessionKey, runId: "worker-after-resume-run", outcome: "ok" });
      await settle();
      clearAutoBumpPending(worker.sessionKey);
      expect(reminded.map((reminder) => reminder.sessionKey)).toEqual([worker.sessionKey]);
      expect(reminded[0].message).toContain(`task_complete(taskId: "${worker.taskId}"`);
      // task_complete and task_fail read the same ledger row task_log just passed.
      expect(getWorkerRunBySession(worker.sessionKey)?.status).not.toBe("cancelled");
      expect(findClaimedTasksForSession(worker.sessionKey)).toHaveLength(1);
    },
    CASE_BUDGET_MS,
  );

  it(
    "cancels a worker with no running turn: recorded, told, and not woken",
    async () => {
      const worker = await arrangeWorker("idle-worker");
      // It has worked before and is idle now: one finished turn, so it has a transcript to be told in.
      await postScenario(worker.sessionKey, [{ type: "text", text: "ready" }]);
      await runWorkerTurn(worker, "worker-cancel-idle-run");
      expect(isEmbeddedPiRunActive(worker.sessionId)).toBe(false);
      expect(testHarnessServerState()?.getCaptures(worker.sessionKey)).toHaveLength(1);

      const cancelled = body(
        await registeredTool("worker_cancel", COORDINATOR).execute("call-cancel", {
          workerSessionKey: worker.sessionKey,
          reason: "no longer needed",
        }),
      );

      expect(cancelled).toMatchObject({
        status: "ok",
        cancelled: true,
        termination: "not_running",
        controlMode: "hard_abort",
        workerNotice: "recorded",
        worker: { workerSessionKey: worker.sessionKey, status: "cancelled" },
      });
      expect(cancelled).not.toHaveProperty("stopError");

      const notices = entriesOf(worker.sessionFile, "worker-cancelled");
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("no longer needed");
      expect(notices[0]).not.toContain("stopped at once");

      // Nothing was running and nothing pending, so nothing was halted or started.
      const row = getSessionEntry(storePath, worker.sessionKey);
      expect(row?.sessionId).toBe(worker.sessionId);
      expect(row?.haltedAt).toBeUndefined();
      await sleep(300);
      expect(isEmbeddedPiRunActive(worker.sessionId)).toBe(false);
      expect(testHarnessServerState()?.getCaptures(worker.sessionKey)).toHaveLength(1);

      const late = body(
        await registeredTool("task_complete", worker.sessionKey).execute("call-late", {
          taskId: worker.taskId,
          jobId: JOB,
          result: "finished anyway",
        }),
      );
      expect(late).toMatchObject({ error: "worker_cancelled" });
    },
    CASE_BUDGET_MS,
  );

  // A manager's stop of the branch a worker is in halts the worker and leaves
  // its ledger row alone, so the reminder that read only the ledger told a
  // halted worker to "continue any remaining work". The halt's own notice
  // says to do nothing more until its manager resumes it.
  it("sends no silent-exit reminder to a halted worker whose ledger row was never cancelled", async () => {
    const worker = await arrangeWorker("halted-worker");
    // The row as the halt's `markHalted` leaves it.
    await SessionStore.mutate(storePath, worker.sessionKey, (row) =>
      row ? { ...row, haltedAt: Date.now(), haltedBy: COORDINATOR } : undefined,
    );
    expect(getSessionEntry(storePath, worker.sessionKey)?.haltedBy).toBe(COORDINATOR);
    expect(getWorkerRunBySession(worker.sessionKey)?.status).not.toBe("cancelled");
    const reminded: Array<{ sessionKey: string; message: string }> = [];
    const endRun = installReminder(reminded);

    // A turn a timer or a callback started ends while the halt stands.
    endRun({ targetSessionKey: worker.sessionKey, runId: "halted-worker-woken-run", outcome: "ok" });
    await settle();
    expect(reminded).toEqual([]);

    // Its manager's message lifts the halt; a silent exit after that is reminded as before.
    expect(await liftSessionHalt({ sessionKey: worker.sessionKey, from: { sessionKey: COORDINATOR } })).toBe(true);
    endRun({ targetSessionKey: worker.sessionKey, runId: "halted-worker-resumed-run", outcome: "ok" });
    await settle();
    clearAutoBumpPending(worker.sessionKey);
    expect(reminded.map((reminder) => reminder.sessionKey)).toEqual([worker.sessionKey]);
  });

  it("says so when a worker that has never run cannot be told", async () => {
    const worker = await arrangeWorker("never-ran-worker");

    const cancelled = body(
      await registeredTool("worker_cancel", COORDINATOR).execute("call-cancel", {
        workerSessionKey: worker.sessionKey,
        reason: "not needed after all",
      }),
    );

    // Recorded all the same; there is no transcript to write the reason into.
    expect(cancelled).toMatchObject({
      cancelled: true,
      termination: "not_running",
      workerNotice: "not_recorded",
      workerNoticeError: expect.any(String),
    });
    expect(getWorkerRunBySession(worker.sessionKey)?.status).toBe("cancelled");
    expect(fs.existsSync(worker.sessionFile)).toBe(false);

    // Nor can a job resume tell it the stop is over: it answers so, and the resume reports the worker.
    const told = await tellRevivedWorker({
      workerSessionKey: worker.sessionKey,
      jobId: JOB,
      reason: "carry on",
      resumedAt: new Date().toISOString(),
    });
    expect(told).toBe(false);
    expect(fs.existsSync(worker.sessionFile)).toBe(false);
  });

  it("refuses an unknown worker, and a worker cancelling itself", async () => {
    const worker = await arrangeWorker("self-cancel-worker");

    const unknown = body(
      await registeredTool("worker_cancel", COORDINATOR).execute("call", {
        workerSessionKey: `agent:${AGENT_ID}:subagent:nobody`,
        reason: "x",
      }),
    );
    expect(unknown).toMatchObject({ status: "error", error: "not_found" });

    const self = body(
      await registeredTool("worker_cancel", worker.sessionKey).execute("call", {
        workerSessionKey: worker.sessionKey,
        reason: "x",
      }),
    );
    expect(self).toMatchObject({ status: "error", error: "invalid_request" });
    expect(String(self.message)).toContain("cannot cancel itself");
    expect(getWorkerRunBySession(worker.sessionKey)?.status).not.toBe("cancelled");
  });
});

import type { HardStopTermination } from "../../../jobs/model/termination-state.js";
import {
  getWorkerRunBySession,
  listWorkerRuns,
  markWorkerTerminal,
  type ListWorkerRunsParams,
} from "../../../jobs/store/worker-ledger.js";
import type { WorkerRun, WorkerRunStatus } from "../../../orchestration/types.js";
import {
  defaultWorkerCancelDeps,
  type WorkerCancelDeps,
  type WorkerCancelNoticeOutcome,
} from "./worker-cancel-stop.js";

const ACTIVE_WORKER_STATUSES: ReadonlySet<WorkerRunStatus> = new Set(["spawning", "running"]);

// Same window the derivedState uses: a spawning/running row with no sign of
// life for this long is a stale suspect, not a live worker.
const WORKER_STALE_MS = 15 * 60 * 1000;

/** True when a nominally-active row has shown no life within the window --
 *  the "phantom active" shape from #112. Shared by derivedState and the
 *  active/terminal counts so the summary can never disagree with the rows. */
function isWorkerStaleSuspect(worker: WorkerRun): boolean {
  if (!ACTIVE_WORKER_STATUSES.has(worker.status)) {
    return false;
  }
  const lastSeenAt = worker.lastSeenAt ?? worker.linkedAt ?? worker.spawnedAt;
  const lastSeenMs = Date.parse(lastSeenAt);
  return Number.isFinite(lastSeenMs) && Date.now() - lastSeenMs > WORKER_STALE_MS;
}

const WorkerListInput = {
  type: "object",
  properties: {
    jobId: { type: "string", description: "Optional job ID to filter workers." },
    runId: { type: "string", description: "Optional run ID to filter workers." },
    taskId: { type: "string", description: "Optional task ID to filter workers." },
    includeTerminal: {
      type: "boolean",
      description: "Include done/failed/cancelled/retired/stale workers. Defaults to false.",
    },
    onlyMine: { type: "boolean", description: "Only list workers started by this session. Defaults to false." },
    limit: { type: "number", description: "Maximum rows to return, 1-500. Defaults to 100." },
  },
} as const;

const WorkerStatusInput = {
  type: "object",
  required: ["workerSessionKey"],
  properties: {
    workerSessionKey: { type: "string", description: "Worker session key to inspect." },
  },
} as const;

const WorkerCancelInput = {
  type: "object",
  required: ["workerSessionKey", "reason"],
  properties: {
    workerSessionKey: { type: "string", description: "Session key of the worker to stop at once." },
    reason: { type: "string", description: "Why the worker should stop." },
  },
} as const;

export function createWorkerListTool(callerSessionKey?: string) {
  return {
    name: "worker_list",
    label: "List Workers",
    description:
      "List persisted job worker sessions from the durable worker ledger. Use this before claiming a job has no active workers. " +
      "The ledger survives gateway restarts and is independent of caller-scoped oc_subagents output.",
    parameters: WorkerListInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        jobId?: string;
        runId?: string;
        taskId?: string;
        includeTerminal?: boolean;
        onlyMine?: boolean;
        limit?: number;
      };
      const query: ListWorkerRunsParams = {
        jobId: input.jobId,
        runId: input.runId,
        taskId: input.taskId,
        includeTerminal: input.includeTerminal === true,
        limit: typeof input.limit === "number" ? input.limit : undefined,
        parentSessionKey: input.onlyMine ? callerSessionKey : undefined,
      };
      const workers = listWorkerRuns(query);
      return json({
        status: "ok",
        source: "worker_ledger",
        filters: {
          jobId: query.jobId ?? null,
          runId: query.runId ?? null,
          taskId: query.taskId ?? null,
          onlyMine: input.onlyMine === true,
          includeTerminal: input.includeTerminal === true,
        },
        counts: {
          total: workers.length,
          // Stale suspects are excluded from `active` (#112): a row whose
          // process is long gone must not inflate the live-worker count.
          active: workers.filter((w) => ACTIVE_WORKER_STATUSES.has(w.status) && !isWorkerStaleSuspect(w)).length,
          staleSuspect: workers.filter(isWorkerStaleSuspect).length,
          terminal: workers.filter((w) => !ACTIVE_WORKER_STATUSES.has(w.status)).length,
        },
        workers: workers.map(projectWorker),
      });
    },
  };
}

export function createWorkerStatusTool() {
  return {
    name: "worker_status",
    label: "Worker Status",
    description:
      "Inspect one worker by session key using the durable worker ledger. Reports job/task/run ownership, status, timestamps, and confidence.",
    parameters: WorkerStatusInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workerSessionKey } = params as { workerSessionKey: string };
      const worker = getWorkerRunBySession(workerSessionKey);
      if (!worker) {
        return json({
          status: "error",
          error: "not_found",
          message: `No worker ledger row found for ${workerSessionKey}.`,
        });
      }
      return json({ status: "ok", source: "worker_ledger", worker: projectWorker(worker) });
    },
  };
}

export function createWorkerCancelTool(callerSessionKey?: string, deps: WorkerCancelDeps = defaultWorkerCancelDeps) {
  return {
    name: "worker_cancel",
    label: "Cancel Worker",
    description:
      "Stop one job worker at once: its running turn is cut (the model call and any tool call in progress end), " +
      "whatever it started below it stops too, and it is told why without being woken. This does NOT delete the session. " +
      "After cancellation is recorded, task tools reject late mutations from that worker. " +
      "To ask a worker to wind down in its own time, message it instead.",
    parameters: WorkerCancelInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workerSessionKey, reason } = params as { workerSessionKey: string; reason: string };
      const before = getWorkerRunBySession(workerSessionKey);
      if (!before) {
        return json({
          status: "error",
          error: "not_found",
          message: `No worker ledger row found for ${workerSessionKey}.`,
        });
      }
      if (callerSessionKey && workerSessionKey === callerSessionKey) {
        // The stop would cut the very turn making this call.
        return json({
          status: "error",
          error: "invalid_request",
          message: "A worker cannot cancel itself. Close your task with task_fail or task_drop instead.",
        });
      }
      // The row first: the stopped run's end is then read as a cancelled
      // worker's, by the task tools and by the silent-exit reminder alike.
      const updated = markWorkerTerminal({
        workerSessionKey,
        status: "cancelled",
        error: reason.slice(0, 500),
      });

      let termination: HardStopTermination;
      let stopError: string | undefined;
      let stopped: Awaited<ReturnType<WorkerCancelDeps["stopWorker"]>> | undefined;
      try {
        stopped = await deps.stopWorker({ sessionKey: workerSessionKey, stopperKey: callerSessionKey });
        if (stopped.harnessSkipped) {
          termination = "failed";
          stopError = "this worker is a coding-harness session, and stopping a harness turn is not done from here";
        } else {
          termination = stopped.abortedRun ? "aborted" : "not_running";
        }
      } catch (err) {
        termination = "failed";
        stopError = (err as Error)?.message ?? String(err);
      }

      let workerNotice: WorkerCancelNoticeOutcome = "not_recorded";
      let workerNoticeError: string | undefined;
      try {
        workerNotice = await deps.tellWorker({
          workerSessionKey,
          cancelledBy: callerSessionKey ?? "unknown session",
          reason,
          jobId: before.jobId,
          taskId: before.taskId,
          termination,
          idempotencyKey: `worker-cancel:${workerSessionKey}:${updated?.endedAt ?? Date.now()}`,
        });
      } catch (err) {
        workerNoticeError = (err as Error)?.message ?? String(err);
      }

      return json({
        status: "ok",
        cancelled: true,
        // What the stop found, not a delivery receipt: the runtime cuts the
        // turn itself. "failed" is the one a caller must not read as stopped.
        termination,
        controlMode: "hard_abort",
        worker: updated ? projectWorker(updated) : projectWorker(before),
        // Whether the worker has been told why; never a turn of its own.
        workerNotice,
        ...(stopError ? { stopError } : {}),
        ...(workerNoticeError ? { workerNoticeError } : {}),
        ...(stopped ? stopReport(stopped) : {}),
      });
    },
  };
}

/** What else the stop did, as `oc_subagents` `kill` reports it; absent when nothing. */
function stopReport(stopped: Awaited<ReturnType<WorkerCancelDeps["stopWorker"]>>) {
  return {
    ...(stopped.cascadeKilled > 0 ? { stoppedBelow: stopped.cascadeKilled } : {}),
    ...(stopped.cascadeFailed ? { notStoppedBelow: stopped.cascadeFailed } : {}),
    ...(stopped.cascadeSkippedAcp ? { harnessSessionsLeftRunning: stopped.cascadeSkippedAcp } : {}),
    ...(stopped.wakesRemoved ? { wakesRemoved: stopped.wakesRemoved } : {}),
    ...(stopped.commandsEnded ? { commandsEnded: stopped.commandsEnded } : {}),
    ...(stopped.commandsNotEnded ? { commandsNotEnded: stopped.commandsNotEnded } : {}),
  };
}

function projectWorker(worker: WorkerRun) {
  // Covers stuck `spawning` rows too (a never-linked spawn on an agent that
  // could not do the task sat "active" forever, #112), not just `running`.
  const stale = isWorkerStaleSuspect(worker);
  return {
    id: worker.id,
    jobId: worker.jobId,
    runId: worker.runId,
    taskId: worker.taskId,
    agentId: worker.agentId,
    workerSessionKey: worker.workerSessionKey,
    subagentRunId: worker.subagentRunId ?? null,
    parentSessionKey: worker.parentSessionKey ?? null,
    coordinatorSessionKey: worker.coordinatorSessionKey ?? null,
    status: worker.status,
    derivedState: stale ? "stale_suspect" : worker.status,
    confidence: worker.status === "stale_unknown" || stale ? "uncertain" : "high",
    // Say outright whether this session can be steered again, so a caller does
    // not have to know which terminal statuses are reversible. `retired` rows
    // lost the reservation they depended on: resuming one wastes a full worker
    // cycle and is then refused at the acceptance gate (#458).
    resumable: worker.status !== "retired",
    spawnedAt: worker.spawnedAt,
    linkedAt: worker.linkedAt ?? null,
    lastSeenAt: worker.lastSeenAt ?? null,
    endedAt: worker.endedAt ?? null,
    error: worker.error ?? null,
  };
}

function json(data: unknown) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

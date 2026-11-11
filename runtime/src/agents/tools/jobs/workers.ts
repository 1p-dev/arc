import { terminationStateFromStops } from "../../../jobs/model/termination-state.js";
import {
  getWorkerRunBySession,
  listWorkerRuns,
  markWorkerTerminal,
  type ListWorkerRunsParams,
} from "../../../jobs/store/worker-ledger.js";
import type { WorkerRun, WorkerRunStatus } from "../../../orchestration/types.js";
import { type InputProvenance, runtimeNoticeInputProvenance } from "../../../sessions/input-provenance.js";

type SubagentRunFn = (params: {
  sessionKey: string;
  message: string;
  deliver: boolean;
  idempotencyKey?: string;
  inputProvenance?: InputProvenance;
}) => Promise<{ runId: string }>;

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
    workerSessionKey: { type: "string", description: "Worker session key to stop cooperatively." },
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

export function createWorkerCancelTool(callerSessionKey?: string, subagentRun?: SubagentRunFn) {
  return {
    name: "worker_cancel",
    label: "Cancel Worker",
    description:
      "Record cancellation intent for a worker and send it a cooperative stop message. This does NOT delete the session. " +
      "After cancellation is recorded, task tools reject late mutations from that worker.",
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
      const updated = markWorkerTerminal({
        workerSessionKey,
        status: "cancelled",
        error: reason.slice(0, 500),
      });

      let stopMessageRunId: string | undefined;
      let stopMessageError: string | undefined;
      if (subagentRun) {
        try {
          const result = await subagentRun({
            sessionKey: workerSessionKey,
            deliver: false,
            idempotencyKey: `worker-cancel:${workerSessionKey}:${Date.now()}`,
            message: [
              "[[oc:worker-cancelled]]",
              `Cancellation requested by ${callerSessionKey ?? "unknown session"}.`,
              `Reason: ${reason}`,
              "Stop work now. Do not call task_complete, task_fail, task_drop, or task_log for the cancelled task.",
            ].join("\n"),
            // No sender session: a manager's message would lift the worker's halt.
            inputProvenance: runtimeNoticeInputProvenance("worker_cancel"),
          });
          stopMessageRunId = result.runId;
        } catch (err) {
          stopMessageError = (err as Error)?.message ?? String(err);
        }
      }

      return json({
        status: "ok",
        cancelled: true,
        // The ledger row is terminal either way; this says only whether the
        // worker was actually told. A queued stop message cannot confirm the
        // worker stopped, so it is never "confirmed" (#390).
        termination: terminationStateFromStops([
          stopMessageRunId !== undefined ? {} : { error: stopMessageError ?? "no stop signal was sent" },
        ]),
        controlMode: "cooperative_stop_message",
        worker: updated ? projectWorker(updated) : projectWorker(before),
        stopMessageRunId,
        stopMessageError,
      });
    },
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

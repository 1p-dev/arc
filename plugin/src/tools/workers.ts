import type { WorkerRun, WorkerRunStatus } from "../types.js";
import {
  getWorkerRunBySession,
  listWorkerRuns,
  markWorkerTerminal,
  type ListWorkerRunsParams,
} from "../worker-ledger.js";

type SubagentRunFn = (params: {
  sessionKey: string;
  message: string;
  deliver: boolean;
  idempotencyKey?: string;
}) => Promise<{ runId: string }>;

const ACTIVE_WORKER_STATUSES: WorkerRunStatus[] = ["spawning", "running"];

const WorkerListInput = {
  type: "object",
  properties: {
    jobId: { type: "string", description: "Optional job ID to filter workers." },
    runId: { type: "string", description: "Optional run ID to filter workers." },
    taskId: { type: "string", description: "Optional task ID to filter workers." },
    includeTerminal: { type: "boolean", description: "Include done/failed/cancelled/stale workers. Defaults to false." },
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
          active: workers.filter((w) => ACTIVE_WORKER_STATUSES.includes(w.status)).length,
          terminal: workers.filter((w) => !ACTIVE_WORKER_STATUSES.includes(w.status)).length,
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
          });
          stopMessageRunId = result.runId;
        } catch (err) {
          stopMessageError = (err as Error)?.message ?? String(err);
        }
      }

      return json({
        status: "ok",
        cancelled: true,
        killConfirmed: false,
        controlMode: "cooperative_stop_message",
        worker: updated ? projectWorker(updated) : projectWorker(before),
        stopMessageRunId,
        stopMessageError,
      });
    },
  };
}

function projectWorker(worker: WorkerRun) {
  const lastSeenAt = worker.lastSeenAt ?? worker.linkedAt ?? worker.spawnedAt;
  const lastSeenMs = Date.parse(lastSeenAt);
  const ageMs = Number.isFinite(lastSeenMs) ? Date.now() - lastSeenMs : null;
  const stale = worker.status === "running" && ageMs != null && ageMs > 15 * 60 * 1000;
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

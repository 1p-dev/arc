import * as fs from "fs/promises";
import * as nodePath from "path";
import { classifyTerminal, clearOperatorAttention, hasPendingOperatorWork } from "../../../jobs/model/safety.js";
import { authoriseTaskMutation, refusedContent } from "../../../jobs/model/task-authorise.js";
import {
  type SessionInputDeliverFn,
  wakeCoordinatorForTaskEvent,
} from "../../../jobs/orchestrator/coordinator-wake.js";
import { withdrawJobInboxEntrySafely } from "../../../jobs/orchestrator/job-inbox-entry.js";
import { withJobLock } from "../../../jobs/orchestrator/job-mutex.js";
import { readReleasedAttemptResult } from "../../../jobs/orchestrator/task-attempt-terminal.js";
import { appendActivity, buildActivity } from "../../../jobs/store/activities.js";
import { getJob, saveJob } from "../../../jobs/store/jobs.js";
import { listRuns } from "../../../jobs/store/runs.js";
import { recordTaskSession } from "../../../jobs/store/task-sessions.js";
import { listTasks, updateTaskFields } from "../../../jobs/store/tasks.js";
import { markWorkerTerminal, workerCancellationRequested } from "../../../jobs/store/worker-ledger.js";
import { getTaggedLogger } from "../../../logging/tagged-log.js";
import type { Job } from "../../../orchestration/types.js";
import { clearWorkerInFlight } from "../../announce-suppression/worker-inflight.js";
import { TaskCompleteInput } from "../registry/tool-schemas.js";

const log = getTaggedLogger("task-complete");

/**
 * A worker names a deleted output with whatever it has to hand: the bare
 * workspace-relative path, the whole `workspace://` link it reported a moment
 * earlier, or either carrying stray punctuation from the prose around it.
 * Reduce all of those to the same shape the declared-output scan produces.
 * Returns "" for a link into another workspace, which this gate never checks.
 */
function normaliseDeclaredPath(raw: string, workspaceId: string): string {
  let rel = raw.trim();
  const link = /^workspace:\/\/([^/\s]+)\/(.+)$/.exec(rel);
  if (link) {
    if (link[1] !== workspaceId) {
      return "";
    }
    rel = link[2];
  }
  return rel
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/[.,;]+$/, "");
}

/**
 * Check that the `workspace://` links a worker declares in its result actually
 * resolve to real files. A worker that bypassed the workspace tools and raw-wrote
 * to a path built from the workspaceId lands in a phantom `workspaces/<uuid>/...`
 * directory the workspace tools never read -- the file looks written to the worker
 * but is invisible to the coordinator, the synthesis step, and the UI (job
 * 005b8509). We only validate links into THIS job's own workspace (the worker's
 * own claim of where it wrote), and only block on a genuine ENOENT, so a compliant
 * worker -- whose `workspace_write_file` returns a canonical link that always
 * resolves -- is never falsely rejected.
 *
 * A worker that deliberately removed one of its own files before completing --
 * a cleanup step, a scratch file that has done its job -- names those paths in
 * `deletedOutputs` and they are dropped from the missing list. At the moment of
 * the check a tidy-up and a phantom write look identical: both are simply
 * absent (#431). Nothing on disk can tell them apart, so the worker's own claim
 * settles it, and everything it does not name stays blocked.
 *
 * Returns the list of declared-but-missing workspace-relative paths.
 */
export async function findMissingDeclaredOutputs(
  job: Job | null,
  result: string,
  deletedOutputs?: string[],
): Promise<string[]> {
  const ws = job?.workspaces?.[0];
  if (!ws || ws.provider !== "local" || !ws.uri || !ws.workspaceId) {
    return [];
  }
  const workspaceId = ws.workspaceId;
  const acknowledged = new Set(
    (deletedOutputs ?? []).map((raw) => normaliseDeclaredPath(raw, workspaceId)).filter((rel) => rel.length > 0),
  );
  const missing: string[] = [];
  const seen = new Set<string>();
  // Stop at prose and serialization delimiters. In particular, a
  // JSON-encoded result places a closing quote immediately after the URL; that
  // quote is not part of the workspace path and must never reach fs.stat.
  const re = /workspace:\/\/([^/\s)\]>"'`]+)\/([^\s)\]>"'`]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(result)) !== null) {
    const wsId = m[1];
    if (wsId !== workspaceId) {
      continue;
    } // only the job's own workspace
    const rel = m[2].replace(/[.,;]+$/, "");
    if (!rel || seen.has(rel)) {
      continue;
    }
    seen.add(rel);
    if (acknowledged.has(rel)) {
      continue;
    } // deliberately deleted, not a phantom write
    try {
      await fs.stat(nodePath.join(ws.uri, rel));
    } catch (e) {
      // Only a genuine "file not there" blocks; other stat errors must not
      // falsely fail a legitimate completion.
      if ((e as { code?: string }).code === "ENOENT") {
        missing.push(rel);
      }
    }
  }
  return missing;
}

export function createTaskCompleteTool(ctxSessionKey?: string, sessionInputDeliver?: SessionInputDeliverFn) {
  return {
    name: "task_complete",
    label: "Complete Task",
    description: "Mark a claimed task as done. Returns the updated task and a list of tasks that are now unblocked.",
    parameters: TaskCompleteInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, jobId, result, deletedOutputs } = params as {
        taskId: string;
        jobId: string;
        result: string;
        deletedOutputs?: unknown;
      };
      // A model can send this as anything; only strings are a usable claim.
      const acknowledgedDeletions = Array.isArray(deletedOutputs)
        ? deletedOutputs.filter((path): path is string => typeof path === "string")
        : [];

      const tasks = await listTasks(jobId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) },
          ],
        };
      }

      const auth = await authoriseTaskMutation(task, ctxSessionKey);
      if (!auth.ok) {
        log.warn(
          {
            evt: "task-mutation-refused",
            tool: "task_complete",
            job: jobId,
            task: taskId,
            session: ctxSessionKey,
            run: auth.run?.id,
          },
          auth.reason ?? "cross-lane mutation",
        );
        return refusedContent(auth);
      }

      // An operator stop already wrote this attempt's terminal result. The
      // stopped turn can survive the exec SIGTERM by seconds and report after
      // it (0.3.206 probe, finding 4: the board went from "Worker stopped by
      // the operator." to a SIGTERM abort, reading as a worker fault for an
      // ending nobody's code caused). The release stands, and no second
      // coordinator notice is sent, because this returns before the wake.
      const releasedResult = readReleasedAttemptResult(task);
      if (releasedResult) {
        log.warn(
          { evt: "task-complete-after-operator-stop", job: jobId, task: taskId, session: ctxSessionKey },
          "late task_complete after an operator stop; the released result stands",
        );
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "operator_stop",
                message:
                  `This task was released when the operator stopped its worker, and that result stands: "${releasedResult}" ` +
                  "Your run was ended by that stop, so this report is about the stop and not about the work. " +
                  "Do not report it again and do not treat it as a failure to recover from; the operator picks the work up when they choose.",
                result: releasedResult,
              }),
            },
          ],
        };
      }

      if (task.status !== "claimed") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "invalid_status",
                message: `Task is "${task.status}"; only claimed tasks can be completed.`,
              }),
            },
          ],
        };
      }

      if (workerCancellationRequested(ctxSessionKey)) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "worker_cancelled",
                message: "This worker has a cancellation request recorded; late task_complete ignored.",
              }),
            },
          ],
        };
      }

      // Output validation (job 005b8509). If the result claims workspace files
      // that do not actually resolve, they were either written with a raw tool
      // to a phantom path instead of via workspace_write_file, or deleted on
      // purpose and named in deletedOutputs (#431). Anything left unaccounted
      // for blocks the completion, so the worker re-writes it properly --
      // turning a silent data-loss into a loud, recoverable failure -- rather
      // than marking the task done with no real deliverable.
      {
        const job = await getJob(jobId);
        const missing = await findMissingDeclaredOutputs(job, result, acknowledgedDeletions);
        if (missing.length > 0) {
          log.warn(
            {
              evt: "task-complete-output-missing",
              job: jobId,
              task: taskId,
              session: ctxSessionKey,
              missing: missing.join(","),
            },
            task.title,
          );
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "output_not_found",
                  message:
                    `Cannot complete: your result references ${missing.length} workspace file(s) that do not exist at the resolved workspace path: ${missing.join(", ")}. ` +
                    `Either the file never reached the workspace -- most often a raw read/write/exec tool writing to a path built from the workspaceId, a phantom "workspaces/<uuid>/..." directory, instead of the workspace tools -- or you deleted it yourself before completing. ` +
                    `If it should be there, re-write each file with workspace_write_file({ workspaceId, basePath, path }) using the workspaceId + basePath from your spawn brief's WORKSPACE CONTRACT, then call task_complete again. ` +
                    `If you removed it on purpose, leave your result as it is and call task_complete again with deletedOutputs: [${missing.map((p) => JSON.stringify(p)).join(", ")}].`,
                  missing,
                }),
              },
            ],
          };
        }
      }

      task.status = "done";
      task.completedAt = new Date().toISOString();
      task.result = result;
      // Atomic single-row update -- mutate the in-memory copy for the
      // downstream unblocked/terminal computation, but persist only this row's
      // changed columns rather than rewriting the whole array.
      await updateTaskFields(jobId, taskId, { status: "done", completedAt: task.completedAt, result });
      await appendActivity(
        jobId,
        buildActivity(jobId, taskId, "completed", task.assignedTo ?? "unknown", result.slice(0, 120), ctxSessionKey),
      );
      recordTaskSession({ jobId, taskId, sessionKey: ctxSessionKey, role: "complete", agentId: task.assignedTo });
      markWorkerTerminal({ workerSessionKey: ctxSessionKey, status: "done" });
      // Worker is done -- stop suppressing its coordinator's run-end announce.
      clearWorkerInFlight(ctxSessionKey);
      log.info(
        {
          evt: "task-completed",
          job: jobId,
          task: taskId,
          session: ctxSessionKey,
          agent: task.assignedTo ?? "unknown",
          ...(acknowledgedDeletions.length > 0 ? { deletedOutputs: acknowledgedDeletions.join(",") } : {}),
        },
        task.title,
      );

      // Wake the coordinator immediately rather than waiting for the
      // worker's run-end announce (~tens of seconds to minutes from
      // here, depending on how much narration the worker emits after
      // task_complete). Marks auto-bump pending on the worker session
      // so the subsequent run-end announce gets suppressed -- the
      // coordinator should see ONE notification, not two.
      wakeCoordinatorForTaskEvent({
        jobId,
        taskId,
        taskTitle: task.title,
        eventType: "completed",
        workerSessionKey: ctxSessionKey,
        sessionInputDeliver,
        logger: log,
      });

      // Find newly unblocked tasks
      const unblocked = tasks.filter(
        (t) =>
          t.status === "pending" &&
          t.dependsOn.length > 0 &&
          t.dependsOn.every((depId) => {
            const dep = tasks.find((d) => d.id === depId);
            return dep?.status === "done";
          }),
      );

      // Auto-complete only when every task AND run is terminal AND clean (#29).
      // "dropped" is an acceptable clean outcome (coordinator-superseded), but a
      // FAILED task/run means the job didn't finish cleanly -- park it for the
      // operator instead of flipping to `completed`.
      {
        const completed = await withJobLock(jobId, async () => {
          // Re-read every terminal input under the same lock used by operator
          // input transitions. This prevents a final task from completing the
          // job with a stale snapshot while a question is being raised.
          const [runs, currentTasks, job] = await Promise.all([listRuns(jobId), listTasks(jobId), getJob(jobId)]);
          const term = classifyTerminal(runs, currentTasks);
          if (!term.allTerminal || !job || job.status !== "active") {
            return;
          }

          if (term.allClean && !hasPendingOperatorWork(job)) {
            job.status = "completed";
            // Clear stale attention flags only after operator work has been
            // ruled out and the clean terminal transition is committed.
            job.orchestrator = clearOperatorAttention(job.orchestrator);
            job.updatedAt = new Date().toISOString();
            await saveJob(job);
            return true;
          } else if (term.hasFailures) {
            job.orchestrator = {
              ...job.orchestrator,
              needsOperatorAt: new Date().toISOString(),
              needsOperatorReason: "Job finished with failed tasks/runs; awaiting operator review.",
            };
            job.updatedAt = new Date().toISOString();
            await saveJob(job);
          }
        });
        if (completed) {
          await withdrawJobInboxEntrySafely(jobId, "job_completed");
        }
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                completed: task,
                unblocked: unblocked.map((t) => ({ id: t.id, title: t.title })),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  };
}

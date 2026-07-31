import * as fs from "fs/promises";
import * as nodePath from "path";
import { TaskCompleteInput } from "../tool-schemas.js";
import { getJob, listRuns, listTasks, recordTaskSession, saveJob, updateTaskFields, appendActivity, buildActivity } from "../registry.js";
import type { Job } from "../types.js";
import { getTaggedLogger } from "../log.js";
import { type SessionInputDeliverFn, wakeCoordinatorForTaskEvent } from "../coordinator-wake.js";
import {
  classifyTerminal,
  clearOperatorAttention,
  hasPendingOperatorWork,
} from "../job-safety.js";
import { withJobLock } from "../job-mutex.js";
import { authoriseTaskMutation, refusedContent } from "./task-authorise.js";
import { clearWorkerInFlight } from "./worker-inflight-tracker.js";
import { markWorkerTerminal, workerCancellationRequested } from "../worker-ledger.js";

const log = getTaggedLogger("task-complete");

/**
 * Check that the `workspace://` links a worker declares in its result actually
 * resolve to real files. A worker that bypassed the workspace tools and raw-wrote
 * to a path built from the workspaceId lands in a phantom `workspaces/<uuid>/...`
 * directory the workspace tools never read -- the file looks written to the worker
 * but is invisible to the coordinator, the synthesis step, and the UI (job
 * 005b8509). We only validate links into THIS job's own workspace (the worker's
 * own claim of where it wrote), and only block on a genuine ENOENT, so a compliant
 * worker -- whose `workspace_write_file` returns a canonical link that always
 * resolves -- is never falsely rejected. Returns the list of declared-but-missing
 * workspace-relative paths.
 */
export async function findMissingDeclaredOutputs(job: Job | null, result: string): Promise<string[]> {
  const ws = job?.workspaces?.[0];
  if (!ws || ws.provider !== "local" || !ws.uri || !ws.workspaceId) return [];
  const missing: string[] = [];
  const seen = new Set<string>();
  // Stop at prose and serialization delimiters. In particular, a
  // JSON-encoded result places a closing quote immediately after the URL; that
  // quote is not part of the workspace path and must never reach fs.stat.
  const re = /workspace:\/\/([^/\s)\]>"'`]+)\/([^\s)\]>"'`]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(result)) !== null) {
    const wsId = m[1];
    if (wsId !== ws.workspaceId) continue; // only the job's own workspace
    const rel = m[2].replace(/[.,;]+$/, "");
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    try {
      await fs.stat(nodePath.join(ws.uri, rel));
    } catch (e) {
      // Only a genuine "file not there" blocks; other stat errors must not
      // falsely fail a legitimate completion.
      if ((e as { code?: string }).code === "ENOENT") missing.push(rel);
    }
  }
  return missing;
}

export function createTaskCompleteTool(ctxSessionKey?: string, sessionInputDeliver?: SessionInputDeliverFn) {
  return {
    name: "task_complete",
    label: "Complete Task",
    description:
      "Mark a claimed task as done. Returns the updated task and a list of tasks that are now unblocked.",
    parameters: TaskCompleteInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { taskId, jobId, result } = params as {
        taskId: string;
        jobId: string;
        result: string;
      };

      const tasks = await listTasks(jobId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Task ${taskId} not found.` }) }],
        };
      }

      const auth = await authoriseTaskMutation(task, ctxSessionKey);
      if (!auth.ok) {
        log.warn(
          { evt: "task-mutation-refused", tool: "task_complete", job: jobId, task: taskId, session: ctxSessionKey, run: auth.run?.id },
          auth.reason ?? "cross-lane mutation",
        );
        return refusedContent(auth);
      }

      if (task.status !== "claimed") {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "invalid_status", message: `Task is "${task.status}"; only claimed tasks can be completed.` }) }],
        };
      }

      if (workerCancellationRequested(ctxSessionKey)) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "worker_cancelled",
              message: "This worker has a cancellation request recorded; late task_complete ignored.",
            }),
          }],
        };
      }

      // Output validation (job 005b8509). If the result claims workspace files
      // that do not actually resolve, the worker most likely wrote them with a
      // raw tool to a phantom path instead of via workspace_write_file. Reject
      // the completion so the worker re-writes them properly -- turning a silent
      // data-loss into a loud, recoverable failure -- rather than marking the
      // task done with no real deliverable.
      {
        const job = await getJob(jobId);
        const missing = await findMissingDeclaredOutputs(job, result);
        if (missing.length > 0) {
          log.warn(
            { evt: "task-complete-output-missing", job: jobId, task: taskId, session: ctxSessionKey, missing: missing.join(",") },
            task.title,
          );
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "output_not_found",
                message:
                  `Cannot complete: your result references ${missing.length} workspace file(s) that do not exist at the resolved workspace path: ${missing.join(", ")}. ` +
                  `This usually means a file was written with a raw read/write/exec tool to a path built from the workspaceId (a phantom "workspaces/<uuid>/..." directory) instead of via the workspace tools. ` +
                  `Re-write each file with workspace_write_file({ workspaceId, basePath, path }) using the workspaceId + basePath from your spawn brief's WORKSPACE CONTRACT, then call task_complete again.`,
                missing,
              }),
            }],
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
      await appendActivity(jobId, buildActivity(jobId, taskId, "completed", task.assignedTo ?? "unknown", result.slice(0, 120), ctxSessionKey));
      recordTaskSession({ jobId, taskId, sessionKey: ctxSessionKey, role: "complete", agentId: task.assignedTo });
      markWorkerTerminal({ workerSessionKey: ctxSessionKey, status: "done" });
      // Worker is done -- stop suppressing its coordinator's run-end announce.
      clearWorkerInFlight(ctxSessionKey);
      log.info(
        { evt: "task-completed", job: jobId, task: taskId, session: ctxSessionKey, agent: task.assignedTo ?? "unknown" },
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
          })
      );

      // Auto-complete only when every task AND run is terminal AND clean (#29).
      // "dropped" is an acceptable clean outcome (coordinator-superseded), but a
      // FAILED task/run means the job didn't finish cleanly -- park it for the
      // operator instead of flipping to `completed`.
      {
        await withJobLock(jobId, async () => {
          // Re-read every terminal input under the same lock used by operator
          // input transitions. This prevents a final task from completing the
          // job with a stale snapshot while a question is being raised.
          const [runs, currentTasks, job] = await Promise.all([
            listRuns(jobId),
            listTasks(jobId),
            getJob(jobId),
          ]);
          const term = classifyTerminal(runs, currentTasks);
          if (!term.allTerminal || !job || job.status !== "active") return;

          if (term.allClean && !hasPendingOperatorWork(job)) {
            job.status = "completed";
            // Clear stale attention flags only after operator work has been
            // ruled out and the clean terminal transition is committed.
            job.orchestrator = clearOperatorAttention(job.orchestrator);
            job.updatedAt = new Date().toISOString();
            await saveJob(job);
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
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            completed: task,
            unblocked: unblocked.map((t) => ({ id: t.id, title: t.title })),
          }, null, 2),
        }],
      };
    },
  };
}

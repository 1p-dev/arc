import { randomUUID } from "crypto";
import { RunCompleteInput } from "../tool-schemas.js";
import {
  getJob,
  listMessages,
  listRuns,
  listTasks,
  saveJob,
  saveMessages,
  updateRun,
} from "../registry.js";
import { withJobLock } from "../job-mutex.js";
import {
  classifyTerminal,
  clearOperatorAttention,
  hasPendingOperatorWork,
} from "../job-safety.js";
import {
  queueJobCompletionTurn,
  type JobCompletionTurnResult,
  type SessionInputDeliver,
} from "../job-completion-turn.js";

export function createRunCompleteTool(completionDeliver?: SessionInputDeliver) {
  return {
    name: "run_complete",
    label: "Complete Run",
    description:
      "Mark a run as done with a summary and report downstream runs unblocked by completion.",
    parameters: RunCompleteInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, runId, summary } = params as {
        jobId: string;
        runId: string;
        summary: string;
      };

      // Lock: reads all runs, updates target + unblocks downstream
      const result = await withJobLock(jobId, async () => {
        // Read the job inside the same lock used by job_request_input and
        // job_provide_input. An earlier snapshot could erase a newly raised
        // operator question when the final run saves the job.
        const job = await getJob(jobId);
        if (!job) {
          return { error: { error: "not_found", message: `Job ${jobId} not found.` } } as const;
        }

        const runs = await listRuns(jobId);
        const run = runs.find((candidate) => candidate.id === runId);
        if (!run) {
          return { error: { error: "not_found", message: `Run ${runId} not found.` } } as const;
        }

        if (run.status === "done") {
          return { error: { error: "already_done", message: `Run ${runId} is already completed.` } } as const;
        }

        // A recovery reminder can be queued while every task is terminal, then
        // arrive after the coordinator has retried or added work. Never let
        // stale completion prose close a run out from under a live worker.
        const activeTasks = (await listTasks(jobId)).filter(
          (task) =>
            task.runId === runId &&
            ["pending", "approved", "claimed", "planning"].includes(task.status),
        );
        if (activeTasks.length > 0) {
          return {
            error: {
              error: "run_has_active_tasks",
              message:
                `Run ${runId} still has active task work: ` +
                activeTasks.map((task) => `${task.id} (${task.status})`).join(", ") +
                ". Re-read job_status and wait for those tasks to become terminal before calling run_complete.",
            },
          } as const;
        }

        // Mark this run done
        await updateRun(run.id, { status: "done", summary });
        run.status = "done";
        run.summary = summary;

        // Compute which downstream runs become unblocked
        const doneRunIds = new Set(
          runs
            .filter((candidate) => candidate.status === "done")
            .map((candidate) => candidate.id),
        );

        const unblockedRuns: string[] = [];
        for (const candidate of runs) {
          if (candidate.status !== "planned") continue;
          if (candidate.dependsOn.length === 0) continue;
          const allDependenciesMet = candidate.dependsOn.every((depId) => doneRunIds.has(depId));
          if (!allDependenciesMet) continue;
          await updateRun(candidate.id, { status: "pending" });
          candidate.status = "pending";
          unblockedRuns.push(candidate.id);
        }

        // Auto-complete only when terminal AND clean (#29). A failed run means
        // the job did not finish cleanly -- park it for the operator instead of
        // flipping to `completed`.
        const term = classifyTerminal(runs);
        const cleanlyComplete = term.allClean && !hasPendingOperatorWork(job);
        if (cleanlyComplete && job.status === "active") {
          job.status = "completed";
          // Clear stale attention flags only after operator work has been
          // ruled out and the clean terminal transition is committed.
          job.orchestrator = clearOperatorAttention(job.orchestrator);
          job.updatedAt = new Date().toISOString();
          await saveJob(job);
        } else if (term.allTerminal && term.hasFailures && job.status === "active") {
          job.orchestrator = {
            ...job.orchestrator,
            needsOperatorAt: new Date().toISOString(),
            needsOperatorReason: "Job finished with failed runs; awaiting operator review.",
          };
          job.updatedAt = new Date().toISOString();
          await saveJob(job);
        }

        return {
          job,
          run,
          runs,
          unblockedRuns,
          allTerminal: term.allTerminal,
          cleanlyComplete,
          hasFailures: term.hasFailures,
        } as const;
      });

      if ("error" in result) {
        return {
          content: [{ type: "text", text: JSON.stringify(result.error) }],
        };
      }

      const { job, run, runs, unblockedRuns, allTerminal, cleanlyComplete, hasFailures } = result;
      const dirtyClose = allTerminal && hasFailures;
      let completionTurn: JobCompletionTurnResult = "skipped";

      if (cleanlyComplete && completionDeliver) {
        try {
          completionTurn = await queueJobCompletionTurn({
            job,
            summary,
            deliver: completionDeliver,
          });
          // "abandoned" must persist too: the stamp is what stops the 30s
          // orchestrator sweep retrying a callback that can never land.
          if (completionTurn === "queued" || completionTurn === "abandoned") {
            job.updatedAt = new Date().toISOString();
            await saveJob(job);
          }
        } catch {
          // The durable orchestrator sweep retries any completion that was not
          // accepted here. Completing the job itself must still succeed.
          completionTurn = "retry";
        }
      }

      const unblockedDescriptions = unblockedRuns
        .map((id) => runs.find((candidate) => candidate.id === id))
        .filter((candidate): candidate is NonNullable<typeof candidate> => Boolean(candidate))
        .map((candidate) => `${candidate.instruction} (${candidate.id})`);

      const coordinatorId = job.team.coordinator.agentId;
      if (coordinatorId) {
        const messages = await listMessages(jobId);
        const subject = `Run completed: ${run.instruction.slice(0, 80)}`;
        const body = [
          `Run "${run.instruction}" (${run.id}) is complete.`,
          `Summary:\n${summary}`,
          unblockedDescriptions.length > 0
            ? `Unblocked runs:\n- ${unblockedDescriptions.join("\n- ")}`
            : "No downstream runs were unblocked.",
          "Use workspace_read_file to review plan.md and run_start for the next phase.",
        ].join("\n\n");

        messages.push({
          id: randomUUID(),
          jobId,
          fromAgentId: "orchestrator",
          toAgentId: coordinatorId,
          inputNeeded: false,
          subject,
          body,
          sentAt: new Date().toISOString(),
          readBy: [],
        });

        messages.push({
          id: randomUUID(),
          jobId,
          fromAgentId: "orchestrator",
          toAgentId: "operator",
          inputNeeded: dirtyClose,
          subject: cleanlyComplete
            ? `Job complete: ${job.title}`
            : dirtyClose
              ? `Job needs review: ${job.title}`
              : subject,
          body: cleanlyComplete
            ? [`Job "${job.title}" has finished. All runs are complete.`, `Final run summary:\n${summary}`].join("\n\n")
            : dirtyClose
              ? [`Job "${job.title}" has finished, but some runs failed, so it is not marked complete.`, `Latest run summary:\n${summary}`, `Review the failed runs and either retry them or close the job.`].join("\n\n")
              : body,
          sentAt: new Date().toISOString(),
          readBy: [],
        });
        await saveMessages(jobId, messages);
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            completed: true,
            runId: run.id,
            summary: run.summary,
            unblockedRuns,
            jobStatus: job.status,
            jobCompleted: job.status === "completed",
            completionTurn,
            hint:
              `${job.status === "completed"
                ? "The job auto-completed with this final run. Do not call job_close."
                : "The job remains open because other runs or review work remain."
              } Now present deliverables to the operator. For EVERY output file, show both: ` +
              "(a) the full workspace location -- workspace name and relative path, e.g. `main / haikus.md` -- and " +
              "(b) a `workspace://workspaceId/path` link using the `workspaceLink` returned by `workspace_write_file`. " +
              "The workspaceId is the UUID from the tool result; never substitute the workspace name, slug, or agent ID. " +
              "If you delegated and have no tool-returned link, say so in words rather than inventing one. Include inline " +
              "previews for small files. Replace every bare filename with a link before sending.",
          }, null, 2),
        }],
      };
    },
  };
}

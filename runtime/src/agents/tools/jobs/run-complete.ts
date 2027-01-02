import { randomUUID } from "crypto";
import { getFlowBuild } from "../../../flowdown/builds/registry.js";
import {
  describeOutstandingPlanItems,
  MAX_LISTED_PLAN_ITEMS,
  readJobPlanProgress,
} from "../../../jobs/model/plan-progress.js";
import { classifyTerminal, clearOperatorAttention, hasPendingOperatorWork } from "../../../jobs/model/safety.js";
import {
  queueJobCompletionTurn,
  type JobCompletionTurnResult,
  type SessionInputDeliver,
} from "../../../jobs/orchestrator/completion-turn.js";
import { postJobInboxEntrySafely, withdrawJobInboxEntrySafely } from "../../../jobs/orchestrator/job-inbox-entry.js";
import { withJobLock } from "../../../jobs/orchestrator/job-mutex.js";
import { getJob, saveJob } from "../../../jobs/store/jobs.js";
import { listMessages, saveMessages } from "../../../jobs/store/mailbox.js";
import { listRuns, updateRun } from "../../../jobs/store/runs.js";
import { listTasks } from "../../../jobs/store/tasks.js";
import { RunCompleteInput } from "../registry/tool-schemas.js";

/**
 * Why a finished run leaves its job open. The generic "other runs or review
 * work remain" sent the 0.3.221 delta read to `job.get` looking for a reason
 * that was not there, while the runs still to finish were known right here.
 */
function describeOpenJob(
  runs: readonly { id: string; status: string; instruction?: string }[],
  finishedRunId: string,
): string {
  const open = runs.filter((r) => r.id !== finishedRunId && !["done", "failed", "cancelled"].includes(r.status));
  if (open.length === 0) {
    return (
      "The job remains open because review work remains: a task is still open, or a failed task is " +
      "waiting for its retry or drop."
    );
  }
  const named = open
    .map((r) => {
      const what = (r.instruction ?? "").replace(/\s+/g, " ").trim();
      return `run ${r.id} (${r.status}${what ? `: ${what.slice(0, 60)}${what.length > 60 ? "..." : ""}` : ""})`;
    })
    .join(", ");
  return `The job remains open: ${named} still ${open.length === 1 ? "has" : "have"} to finish. It completes when every run and task is terminal.`;
}

export function createRunCompleteTool(completionDeliver?: SessionInputDeliver) {
  return {
    name: "run_complete",
    label: "Complete Run",
    description: "Mark a run as done with a summary and report downstream runs unblocked by completion.",
    parameters: RunCompleteInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, runId, summary, planStagesResolved, planStagesResolvedReason, nothingDoneReason, buildId } =
        params as {
          jobId: string;
          runId: string;
          summary: string;
          planStagesResolved?: boolean;
          planStagesResolvedReason?: string;
          nothingDoneReason?: string;
          buildId?: string;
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
        const allTasks = await listTasks(jobId);
        const activeTasks = allTasks.filter(
          (task) => task.runId === runId && ["pending", "approved", "claimed", "planning"].includes(task.status),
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

        // Completing this run may be what completes the JOB -- and a job that
        // completes with mandatory plan stages never created is issue #272: the
        // task board was terminal, so the objective read as met. Only gate the
        // last run standing; a mid-pipeline run legitimately finishes with later
        // phases still unchecked, and blocking it would stall every pipeline job.
        // Tasks count too (task #74): a run completed with a failed task left
        // behind used to read as clean here, while every other reader of the
        // board (task_complete, the health check, attention) already counted
        // the tasks. A compile whose only task failed completed its job.
        const wouldCompleteJob = classifyTerminal(
          runs.map((candidate) => (candidate.id === runId ? { ...candidate, status: "done" as const } : candidate)),
          allTasks,
        ).allTerminal;
        // A job in which no task was ever done is not complete. The 0.3.220
        // shakedown's compile coordinator, started on a flow with no REVIEW.md
        // beside it, dropped its one task and completed the run; the job read
        // as done with nothing built (task #73). A coordinator that finds no
        // work says so through job_cancel, or asks, or adds the work.
        // "Nothing done" is nothing attempted: no task done AND none failed. A
        // failed task left behind is a different case, handled below by the
        // dirty close that parks the job for the operator's review.
        if (
          wouldCompleteJob &&
          !nothingDoneReason?.trim() &&
          !allTasks.some((task) => task.status === "done" || task.status === "failed")
        ) {
          return {
            error: {
              error: "nothing_done",
              message:
                `Completing run ${runId} would complete this job with no task done ` +
                `(${allTasks.length} created, none done). A job that did no work is not complete: ` +
                "if the input was missing or the work impossible, job_cancel(jobId, reason) says why; " +
                "if the operator must decide, operator_ask; if the work is still to do, task_add + " +
                "task_spawn_worker. To complete anyway, say why with nothingDoneReason; it is recorded " +
                "on the job's message board.",
              tasksCreated: allTasks.length,
            },
          } as const;
        }
        // A compile job completes on an accepted build and nothing else: the
        // coordinator's own skill says so, and the 0.3.220 re-drive completed
        // one with "no build was produced" while the build record was still
        // settling (task #74). The record is the witness, not the report.
        if (wouldCompleteJob && job.team?.config?.workflow?.kind === "flowdown-compile") {
          const build = buildId?.trim() ? getFlowBuild(buildId.trim()) : null;
          if (!build || build.status !== "built") {
            return {
              error: {
                error: "build_not_accepted",
                message:
                  `Completing run ${runId} would complete this compile job without an accepted build. ` +
                  "Pass buildId with the id flow_build returned as accepted; a compile with no accepted " +
                  "build is not complete. If the compile failed, job_cancel(jobId, reason) or task_retry the " +
                  "compiler task. The build record can settle a few minutes after the artifact is written, so " +
                  "read flow.builds.list for this flow again before deciding it never came.",
                ...(buildId?.trim() ? { buildId: buildId.trim(), buildStatus: build?.status ?? "not_found" } : {}),
              },
            } as const;
          }
        }
        if (wouldCompleteJob && !planStagesResolved) {
          const progress = await readJobPlanProgress(job);
          if (progress.outstanding.length > 0 && progress.location) {
            return {
              error: {
                error: "plan_stages_outstanding",
                message:
                  `Completing run ${runId} would complete this job, but its plan still has ` +
                  `${progress.outstanding.length} unchecked item(s) in ${progress.location.relPath}:\n` +
                  describeOutstandingPlanItems(progress.outstanding) +
                  "\n\nDo the outstanding work (task_add + task_spawn_worker), or edit the plan: " +
                  "tick an item that is already done, or strike one that is genuinely not needed " +
                  "(`- [-] <item> -- dropped: <why>`) so the plan records the decision. " +
                  "If neither fits, call run_complete again with planStagesResolved=true and " +
                  "planStagesResolvedReason=<why>.",
                planPath: progress.location.relPath,
                workspaceId: progress.location.workspaceId ?? null,
                outstanding: progress.outstanding.slice(0, MAX_LISTED_PLAN_ITEMS),
                outstandingCount: progress.outstanding.length,
              },
            } as const;
          }
        }

        if (planStagesResolved && !planStagesResolvedReason?.trim()) {
          return {
            error: {
              error: "plan_override_needs_reason",
              message:
                "planStagesResolved=true requires planStagesResolvedReason explaining why the " +
                "unchecked plan items do not block completion.",
            },
          } as const;
        }

        // Mark this run done
        await updateRun(run.id, { status: "done", summary });
        run.status = "done";
        run.summary = summary;

        // Compute which downstream runs become unblocked
        const doneRunIds = new Set(
          runs.filter((candidate) => candidate.status === "done").map((candidate) => candidate.id),
        );

        const unblockedRuns: string[] = [];
        for (const candidate of runs) {
          if (candidate.status !== "planned") {
            continue;
          }
          if (candidate.dependsOn.length === 0) {
            continue;
          }
          const allDependenciesMet = candidate.dependsOn.every((depId) => doneRunIds.has(depId));
          if (!allDependenciesMet) {
            continue;
          }
          await updateRun(candidate.id, { status: "pending" });
          candidate.status = "pending";
          unblockedRuns.push(candidate.id);
        }

        // Auto-complete only when terminal AND clean (#29). A failed run means
        // the job did not finish cleanly -- park it for the operator instead of
        // flipping to `completed`.
        const term = classifyTerminal(runs, allTasks);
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
            needsOperatorReason: "Job finished with failed runs or tasks; awaiting operator review.",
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
          nothingDone: !allTasks.some((task) => task.status === "done" || task.status === "failed"),
        } as const;
      });

      if ("error" in result) {
        return {
          content: [{ type: "text", text: JSON.stringify(result.error) }],
        };
      }

      const { job, run, runs, unblockedRuns, allTerminal, cleanlyComplete, hasFailures, nothingDone } = result;
      const dirtyClose = allTerminal && hasFailures;
      if (cleanlyComplete) {
        await withdrawJobInboxEntrySafely(jobId, "job_completed");
      }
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
              ? [
                  `Job "${job.title}" has finished, but some runs or tasks failed, so it is not marked complete.`,
                  `Latest run summary:\n${summary}`,
                  `Review the failed runs and either retry them or close the job.`,
                ].join("\n\n")
              : body,
          sentAt: new Date().toISOString(),
          readBy: [],
        });

        // An overridden plan gate is a judgement call about the objective, so it
        // is recorded where the operator reads the job rather than only in a log.
        if (planStagesResolved && planStagesResolvedReason?.trim()) {
          messages.push({
            id: randomUUID(),
            jobId,
            fromAgentId: "orchestrator",
            toAgentId: "operator",
            inputNeeded: false,
            subject: `Run completed with plan items still unchecked: ${job.title}`,
            body: [
              `Run "${run.instruction}" (${run.id}) was completed while plan.md still had unchecked items.`,
              `Coordinator's reason:\n${planStagesResolvedReason.trim()}`,
            ].join("\n\n"),
            sentAt: new Date().toISOString(),
            readBy: [],
          });
        }
        // Completing with nothing done is the same kind of judgement call, and
        // is recorded in the same place.
        if (nothingDoneReason?.trim() && nothingDone) {
          messages.push({
            id: randomUUID(),
            jobId,
            fromAgentId: "orchestrator",
            toAgentId: "operator",
            inputNeeded: false,
            subject: `Job completed with no task done: ${job.title}`,
            body: [
              `Run "${run.instruction}" (${run.id}) completed the job with no task done.`,
              `Coordinator's reason:\n${nothingDoneReason.trim()}`,
            ].join("\n\n"),
            sentAt: new Date().toISOString(),
            readBy: [],
          });
        }

        await saveMessages(jobId, messages);
      }

      // The inbox gets the dirty close too, one entry per job, beside the mailbox copy.
      if (dirtyClose) {
        await postJobInboxEntrySafely({
          jobId,
          runId: run.id,
          title: `Job needs review: ${job.title}`,
          context: [
            `Job "${job.title}" has finished, but some runs or tasks failed, so it is not marked complete.`,
            "Review the failed runs and either retry them or close the job.",
          ].join("\n\n"),
          kind: "ask",
          urgency: "normal",
        });
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                completed: true,
                runId: run.id,
                summary: run.summary,
                unblockedRuns,
                jobStatus: job.status,
                jobCompleted: job.status === "completed",
                completionTurn,
                hint:
                  `${
                    job.status === "completed"
                      ? "The job auto-completed with this final run. Do not call job_close."
                      : describeOpenJob(runs, run.id)
                  } Now present deliverables to the operator. For EVERY output file, show both: ` +
                  "(a) the full workspace location -- workspace name and relative path, e.g. `main / haikus.md` -- and " +
                  "(b) a `workspace://workspaceId/path` link using the `workspaceLink` returned by `workspace_write_file`. " +
                  "The workspaceId is the UUID from the tool result; never substitute the workspace name, slug, or agent ID. " +
                  "If you delegated and have no tool-returned link, say so in words rather than inventing one. Include inline " +
                  "previews for small files. Replace every bare filename with a link before sending.",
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

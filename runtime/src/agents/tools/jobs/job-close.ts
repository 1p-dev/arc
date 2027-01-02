import { randomUUID } from "crypto";
import { emitJobUpdated } from "../../../infra/domain-events/publishers.js";
import {
  describeOutstandingPlanItems,
  MAX_LISTED_PLAN_ITEMS,
  readJobPlanProgress,
} from "../../../jobs/model/plan-progress.js";
import { clearOperatorAttention } from "../../../jobs/model/safety.js";
import { withdrawJobInboxEntrySafely } from "../../../jobs/orchestrator/job-inbox-entry.js";
import { getJob, saveJob } from "../../../jobs/store/jobs.js";
import { listMessages, saveMessages } from "../../../jobs/store/mailbox.js";
import { listRuns, updateRun } from "../../../jobs/store/runs.js";

export function createJobCloseTool() {
  return {
    name: "job_close",
    label: "Close Job",
    description:
      "Mark a job as completed after its objective has been met. This refuses active runs. " +
      "If the operator asks to stop/cancel work, use job_cancel instead.",
    parameters: {
      type: "object",
      required: ["jobId", "summary"],
      properties: {
        jobId: { type: "string" },
        summary: {
          type: "string",
          description: "Summary of what the job accomplished.",
        },
        planStagesResolved: {
          type: "boolean",
          description:
            "Set true only to close while plan.md still has unchecked items. Prefer editing plan.md instead -- tick an item that is done, or strike it (`- [-] ... dropped: <why>`) if it is genuinely not needed -- so the plan records the decision. Requires planStagesResolvedReason.",
        },
        planStagesResolvedReason: {
          type: "string",
          description:
            "Why the unchecked plan items do not block closing. Required when planStagesResolved is true; recorded on the job's message board.",
        },
      },
    } as const,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, summary, planStagesResolved, planStagesResolvedReason } = params as {
        jobId: string;
        summary: string;
        planStagesResolved?: boolean;
        planStagesResolvedReason?: string;
      };

      const job = await getJob(jobId);
      if (!job) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${jobId} not found.` }) }],
        };
      }

      if (job.status !== "active") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "invalid_status", message: `Job is already ${job.status}.` }),
            },
          ],
        };
      }

      const runs = await listRuns(jobId);
      const activeRuns = runs.filter((run) => run.status === "active");
      if (activeRuns.length > 0) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "active_runs",
                message: "job_close refuses active runs. Use job_cancel to stop/cancel active work.",
                activeRunIds: activeRuns.map((run) => run.id),
              }),
            },
          ],
        };
      }

      // Same objective-vs-board rule as run_complete (#272). job_close is the
      // blunter of the two: it also marks every planned/pending run "skipped",
      // so closing over an unfinished plan discards work that was scheduled.
      if (!planStagesResolved) {
        const progress = await readJobPlanProgress(job);
        if (progress.outstanding.length > 0 && progress.location) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "plan_stages_outstanding",
                  message:
                    `This job's plan still has ${progress.outstanding.length} unchecked item(s) in ` +
                    `${progress.location.relPath}:\n` +
                    describeOutstandingPlanItems(progress.outstanding) +
                    "\n\nDo the outstanding work, or edit the plan: tick an item that is already " +
                    "done, or strike one that is genuinely not needed (`- [-] <item> -- dropped: <why>`) " +
                    "so the plan records the decision. If neither fits, call job_close again with " +
                    "planStagesResolved=true and planStagesResolvedReason=<why>.",
                  planPath: progress.location.relPath,
                  workspaceId: progress.location.workspaceId ?? null,
                  outstanding: progress.outstanding.slice(0, MAX_LISTED_PLAN_ITEMS),
                  outstandingCount: progress.outstanding.length,
                }),
              },
            ],
          };
        }
      }

      if (planStagesResolved && !planStagesResolvedReason?.trim()) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "plan_override_needs_reason",
                message:
                  "planStagesResolved=true requires planStagesResolvedReason explaining why the " +
                  "unchecked plan items do not block closing.",
              }),
            },
          ],
        };
      }

      job.status = "completed";
      // Clear the operator-attention flags or the closed job keeps showing
      // "Needs attention" (those flags outrank wire status in the UI).
      job.orchestrator = clearOperatorAttention(job.orchestrator);
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
      emitJobUpdated(jobId, { field: "status", status: "completed" });
      await withdrawJobInboxEntrySafely(jobId, "job_closed");

      // Mark any planned/pending runs as done so they don't clutter the board
      for (const run of runs) {
        if (run.status === "planned" || run.status === "pending") {
          await updateRun(run.id, { status: "done", summary: "Skipped -- job closed before this run started." });
        }
      }

      // Notify operator
      const messages = await listMessages(jobId);
      messages.push({
        id: randomUUID(),
        jobId,
        fromAgentId: "orchestrator",
        toAgentId: "operator",
        inputNeeded: false,
        subject: `Job closed: ${job.title}`,
        body: `Job "${job.title}" has been closed.\n\nSummary:\n${summary}`,
        sentAt: new Date().toISOString(),
        readBy: [],
      });

      if (planStagesResolved && planStagesResolvedReason?.trim()) {
        messages.push({
          id: randomUUID(),
          jobId,
          fromAgentId: "orchestrator",
          toAgentId: "operator",
          inputNeeded: false,
          subject: `Job closed with plan items still unchecked: ${job.title}`,
          body: [
            `Job "${job.title}" was closed while plan.md still had unchecked items.`,
            `Coordinator's reason:\n${planStagesResolvedReason.trim()}`,
          ].join("\n\n"),
          sentAt: new Date().toISOString(),
          readBy: [],
        });
      }

      await saveMessages(jobId, messages);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                closed: true,
                jobId,
                summary,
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

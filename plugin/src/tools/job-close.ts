import { randomUUID } from "crypto";
import { JobIdInput } from "../tool-schemas.js";
import { getJob, listMessages, listRuns, saveJob, saveMessages, updateRun } from "../registry.js";
import { emitJobUpdated } from "../events/publishers.js";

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
      },
    } as const,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, summary } = params as { jobId: string; summary: string };

      const job = await getJob(jobId);
      if (!job) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${jobId} not found.` }) }],
        };
      }

      if (job.status !== "active") {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "invalid_status", message: `Job is already ${job.status}.` }) }],
        };
      }

      const runs = await listRuns(jobId);
      const activeRuns = runs.filter((run) => run.status === "active");
      if (activeRuns.length > 0) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "active_runs",
              message: "job_close refuses active runs. Use job_cancel to stop/cancel active work.",
              activeRunIds: activeRuns.map((run) => run.id),
            }),
          }],
        };
      }

      job.status = "completed";
      // Clear every operator-action flag. The UI's deriveJobState
      // (ui/src/lib/jobState.ts) treats bailedOutAt / needsOperatorAt /
      // pendingReview as ranking ABOVE the wire status -- a closed job
      // that still has any of these set keeps showing as "Needs attention"
      // or "Needs input" in the list and detail views. job_cancel already
      // does this; job_close has to as well or the operator can never
      // make the badge go away short of archive.
      job.orchestrator = {
        ...job.orchestrator,
        needsResume: false,
        needsResumeReason: undefined,
        needsResumeSince: undefined,
        bailedOutAt: undefined,
        needsOperatorAt: undefined,
        needsOperatorReason: undefined,
        operatorAlertedAt: undefined,
        operatorBubbleAt: undefined,
        pendingReview: undefined,
      };
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
      emitJobUpdated(jobId, { field: "status", status: "completed" });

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
      await saveMessages(jobId, messages);

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            closed: true,
            jobId,
            summary,
          }, null, 2),
        }],
      };
    },
  };
}

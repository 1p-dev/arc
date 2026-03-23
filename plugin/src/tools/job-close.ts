import { randomUUID } from "crypto";
import { JobIdInput } from "../tool-schemas.js";
import { getJob, listMessages, listRuns, saveJob, saveMessages, saveRuns } from "../registry.js";
import { emitJobUpdated } from "../events/publishers.js";

export function createJobCloseTool() {
  return {
    name: "job_close",
    label: "Close Job",
    description:
      "Mark a job as completed. Use this when the job objective has been met " +
      "or the operator requests closure, even if some planned/pending runs remain. " +
      "Active runs are NOT stopped -- they will finish on their own.",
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

      job.status = "completed";
      job.updatedAt = new Date().toISOString();
      await saveJob(job);
      emitJobUpdated(jobId, { field: "status", status: "completed" });

      // Mark any planned/pending runs as done so they don't clutter the board
      const runs = await listRuns(jobId);
      let runsChanged = false;
      for (const run of runs) {
        if (run.status === "planned" || run.status === "pending") {
          run.status = "done";
          run.summary = "Skipped -- job closed before this run started.";
          runsChanged = true;
        }
      }
      if (runsChanged) {
        await saveRuns(jobId, runs);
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

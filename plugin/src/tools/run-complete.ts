import { randomUUID } from "crypto";
import { RunCompleteInput } from "../tool-schemas.js";
import { getJob, listMessages, listRuns, saveJob, saveMessages, saveRuns } from "../registry.js";

export function createRunCompleteTool() {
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

      const job = await getJob(jobId);
      if (!job) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${jobId} not found.` }) }],
        };
      }

      const runs = await listRuns(jobId);
      const run = runs.find((candidate) => candidate.id === runId);
      if (!run) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Run ${runId} not found.` }) }],
        };
      }

      if (run.status === "done") {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "already_done", message: `Run ${runId} is already completed.` }) }],
        };
      }

      run.status = "done";
      run.summary = summary;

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
        candidate.status = "pending";
        unblockedRuns.push(candidate.id);
      }

      await saveRuns(jobId, runs);

      // Auto-complete job when all runs are terminal (done or failed)
      const allTerminal = runs.length > 0 && runs.every((r) => r.status === "done" || r.status === "failed");
      if (allTerminal && job.status === "active") {
        job.status = "completed";
        job.updatedAt = new Date().toISOString();
        await saveJob(job);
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
          inputNeeded: allTerminal,
          subject: allTerminal ? `Job complete: ${job.title}` : subject,
          body: allTerminal
            ? [`Job "${job.title}" has finished. All runs are complete.`, `Final run summary:\n${summary}`].join("\n\n")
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
          }, null, 2),
        }],
      };
    },
  };
}

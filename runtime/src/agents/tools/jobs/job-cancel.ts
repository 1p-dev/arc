import { cancelJob, type JobCancelSubagentRun } from "../../../jobs/lifecycle/cancel.js";
import type { SessionInputDeliver } from "../../../jobs/orchestrator/completion-turn.js";

const JobCancelInput = {
  type: "object",
  required: ["jobId", "reason"],
  properties: {
    jobId: { type: "string" },
    reason: { type: "string", description: "Why the job is being cancelled." },
  },
} as const;

/**
 * The agent-facing face of `cancelJob`.
 *
 * Every rule about what cancelling a job does -- the order of the durable
 * writes, the cooperative stops, what the response may honestly claim -- lives
 * in `jobs/lifecycle/cancel.ts`, shared with the `job.cancel` runtime method
 * the job page calls. This file is the tool schema, the description the agent
 * reads, and the JSON envelope.
 */
export function createJobCancelTool(
  callerSessionKey?: string,
  subagentRun?: JobCancelSubagentRun,
  cancellationDeliver?: SessionInputDeliver,
) {
  return {
    name: "job_cancel",
    label: "Cancel Job",
    description:
      "START cancelling an active job: mark active/planned work cancelled, record cancellation for known " +
      "workers, and send cooperative stop messages to them and to the coordinator. " +
      "This RETURNS BEFORE CANCELLATION HAS TAKEN EFFECT. Stopping an agent is a request, not a kill: a " +
      "coordinator that was mid-turn keeps its tools and may take another turn after this returns, and has " +
      "been observed creating a task seconds later. Do not report the job as stopped on the strength of this " +
      "response. Read `termination` and `cancellationTurn`, confirm with job_status, and call job_cancel " +
      "again if work appeared in the gap. `termination: \"requested\"` means the stop was delivered and a worker " +
      "mid-tool-call may take a moment to notice; `\"failed\"` means nothing running was reached and it may still " +
      "be working, so say so plainly. Cancelling pauses the job, it does not destroy it: job_resume brings its runs, " +
      "tasks and workers back, so never tell the operator cancelled work is gone or has to be started again. " +
      "Use this when the operator says stop/cancel everything. " +
      "Do NOT use job_close for cancellation.",
    parameters: JobCancelInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, reason } = params as { jobId: string; reason: string };
      return json(await cancelJob({ jobId, reason, callerSessionKey, subagentRun, cancellationDeliver }));
    },
  };
}

function json(data: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

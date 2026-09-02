import { rearmJobForResume, type ResumeDispatcher } from "../../../jobs/lifecycle/resume.js";

export type { ResumeDispatcher } from "../../../jobs/lifecycle/resume.js";

const JobResumeInput = {
  type: "object",
  required: ["jobId", "reason"],
  properties: {
    jobId: { type: "string" },
    reason: { type: "string", description: "Why the job should resume." },
  },
} as const;

/**
 * The agent-facing face of `rearmJobForResume`.
 *
 * The rules -- refuse a pending review, revive cancelled work, whose resume
 * budget resets -- live in `jobs/lifecycle/resume.ts`, shared with the
 * `job.resume` gateway method the job page calls. This file is the tool
 * schema, the description the agent reads, and the JSON envelope.
 */
export function createJobResumeTool(
  dispatchResume?: ResumeDispatcher,
  /**
   * The chat asking for the resume. A resume is an operator picking the job
   * back up, so from here on this is the chat the job talks to -- its later
   * questions and callbacks follow the current objective rather than the one
   * the job was created under (#525). Absent for callers with no chat behind
   * them; the orchestrator's own timer resume never comes through this tool.
   */
  callerSessionKey?: string,
) {
  return {
    name: "job_resume",
    label: "Resume Job",
    description:
      "Re-arm a job for coordinator resume: clears the needs-operator attention flag, sets needsResume, and reactivates the job. " +
      "Called from the job's own coordinator or a worker it leaves the resume budget and any bail-out in place, so a job that cannot progress still stops; an operator resume resets both. " +
      "Works on any job, including a cancelled one -- cancelling pauses work, it does not destroy it, so resuming brings back the " +
      "cancelled runs, tasks and workers with their sessions and workspace intact. " +
      "A job awaiting operator input is the one exception: answer it with job_provide_input instead.",
    parameters: JobResumeInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, reason } = params as { jobId: string; reason: string };
      return json(await rearmJobForResume({ jobId, reason, callerSessionKey, dispatchResume }));
    },
  };
}

function json(data: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

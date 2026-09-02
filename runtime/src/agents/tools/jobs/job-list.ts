import { listJobs } from "../../../jobs/store/jobs.js";

export function createJobListTool() {
  return {
    name: "job_list",
    label: "List Jobs",
    description: "List all jobs with coordinator and member summary.",
    parameters: {},
    async execute() {
      const jobs = await listJobs();
      const summary = jobs.map((job) => ({
        id: job.id,
        title: job.title,
        status: job.status,
        coordinatorRole: job.team.coordinator.role,
        coordinatorMode: job.team.coordinator.mode,
        memberCount: job.team.members.length,
        runCount: job.runs.length,
        updatedAt: job.updatedAt,
      }));

      return {
        content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
      };
    },
  };
}

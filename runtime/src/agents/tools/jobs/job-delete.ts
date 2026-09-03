// job_delete: remove one or more jobs from the orchestration database.
//
// Destructive and irreversible -- this hard-deletes the job row plus every
// task, run, message, and activity attached to it. Used for cleanup of test
// or aborted jobs that should not stay in the operator's history. Distinct
// from `job_close` (mark completed, keep the row) and `job_cancel` (stop
// live work, mark cancelled, keep the row).
//
// Safety:
//   - Refuses jobs whose status is `active`. Caller must close or cancel
//     first. This prevents an accidental "clear everything" sweep from
//     wiping a job that's still doing work.
//   - Requires a non-empty `reason`. Forces the LLM to articulate why
//     deletion is appropriate so the operator can audit the call later.
//   - Accepts a batch of `jobIds`. Each is processed independently so a
//     mid-batch failure / skip does not abort the rest. Returns a
//     per-job result list plus a summary.
//
// The matching runtime RPC `job.delete` is what the UI's three-dots
// "Delete" button calls; this tool gives an LLM-callable surface with
// safety pre-checks and batch support that the raw RPC lacks.

import { deleteJob, getJob } from "../../../jobs/store/jobs.js";
import type { WorkspaceOutcome } from "../../../jobs/store/jobs.js";
import { getTaggedLogger } from "../../../logging/tagged-log.js";

const log = getTaggedLogger("job-delete");

/** What happened to a job's directory on disk. */
type DeleteOutcome =
  | { jobId: string; status: "deleted"; title?: string; workspaces?: WorkspaceOutcome[] }
  | { jobId: string; status: "skipped"; reason: string; jobStatus?: string }
  | { jobId: string; status: "error"; error: string; message?: string };

export const JobDeleteInput = {
  type: "object",
  required: ["jobIds", "reason"],
  properties: {
    jobIds: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      description:
        "One or more job IDs to delete. Each is processed independently -- a skip or error for one does not stop the rest. " +
        "Pass a single-element array to delete just one job.",
    },
    reason: {
      type: "string",
      minLength: 1,
      description:
        'Short audit note: why these jobs are being deleted (e.g. "test job cleanup", "duplicate of <id>", "operator request after review"). ' +
        "Stored in the tool result so a future audit can see the rationale.",
    },
  },
} as const;

export function createJobDeleteTool() {
  return {
    name: "job_delete",
    label: "Delete Job",
    description:
      "Permanently remove one or more jobs from the orchestration database " +
      "(tasks, runs, messages, activity -- everything). Use for test cleanup " +
      "or removing aborted jobs that should not stay in the operator's history. " +
      "Refuses jobs whose status is `active` -- close or cancel them first. " +
      "Accepts a single-element array OR a batch. Use `job_close` to mark a " +
      "completed job done without removing it, or `job_cancel` to stop a live " +
      "job. This is the only way to actually remove a row. " +
      "The job's directory on disk is removed only when it is empty; when it still holds the workers' output it is KEPT and its path is named in the result, so nothing is destroyed silently.",
    parameters: JobDeleteInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobIds: rawJobIds, reason } = params as { jobIds: unknown; reason: unknown };

      // Defensive: tool-schemas usually catch this, but a malformed call
      // would otherwise read .length on undefined.
      if (!Array.isArray(rawJobIds) || rawJobIds.length === 0) {
        return errorContent("invalid_jobIds", "`jobIds` must be a non-empty array of job IDs.");
      }
      if (typeof reason !== "string" || reason.trim() === "") {
        return errorContent(
          "missing_reason",
          "`reason` is required -- a short note explaining why these jobs are being deleted (for the audit trail).",
        );
      }

      const jobIds = rawJobIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter((id) => id !== "");
      if (jobIds.length === 0) {
        return errorContent("invalid_jobIds", "No usable job IDs in the input (all empty / non-string after trim).");
      }

      const outcomes: DeleteOutcome[] = [];
      for (const jobId of jobIds) {
        try {
          const job = await getJob(jobId);
          if (!job) {
            outcomes.push({ jobId, status: "skipped", reason: "not_found" });
            continue;
          }
          if (job.status === "active") {
            // Refuse to delete a live job. The LLM should close or cancel
            // it first; a sweep that includes an in-flight job is almost
            // certainly an error.
            outcomes.push({
              jobId,
              status: "skipped",
              reason: "job is active -- close or cancel it before deleting",
              jobStatus: job.status,
            });
            continue;
          }
          // The directory settle lives in `deleteJob` itself now, so the RPC
          // route gets it too (#642). This tool just reports what came back.
          const result = await deleteJob(jobId);
          if (result.deleted) {
            outcomes.push({
              jobId,
              status: "deleted",
              title: job.title,
              ...(result.workspaces?.length ? { workspaces: result.workspaces } : {}),
            });
            log.info({ evt: "job-deleted", job: jobId, by: "tool", reason: reason.slice(0, 200) }, job.title);
          } else {
            outcomes.push({ jobId, status: "skipped", reason: "row vanished mid-delete" });
          }
        } catch (err: any) {
          outcomes.push({
            jobId,
            status: "error",
            error: err?.code ?? "delete_failed",
            message: err?.message ?? String(err),
          });
          log.warn({ evt: "job-delete-error", job: jobId, error: err?.message ?? String(err) }, "failed to delete job");
        }
      }

      const deleted = outcomes.filter((o) => o.status === "deleted").length;
      const skipped = outcomes.filter((o) => o.status === "skipped").length;
      const errored = outcomes.filter((o) => o.status === "error").length;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                reason,
                summary: { deleted, skipped, errored, total: outcomes.length },
                results: outcomes,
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

function errorContent(code: string, message: string) {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: code, message }) }],
  };
}

import * as fs from "fs/promises";
import { getJob, saveJob } from "../../../jobs/store/jobs.js";
import type { WorkspaceRef } from "../../../orchestration/types.js";
import { ensureNamedWorkspaceForLocalPath, workspaceGet } from "../../../workspaces/manager.js";
import { toolRefusalResult } from "../registry/tool-result.js";

export function createJobWorkspaceRepairTool() {
  return {
    name: "job_workspace_repair",
    label: "Repair Job Workspaces",
    description: "Check and repair broken workspace links on a job.",
    parameters: {
      type: "object",
      required: ["jobId"],
      properties: {
        jobId: {
          type: "string",
          description: "The job ID to repair workspace links for.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId } = params as { jobId: string };

      const job = await getJob(jobId);
      if (!job) {
        return toolRefusalResult("not_found", `Job ${jobId} not found.`);
      }

      if (!job.workspaces?.length) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ status: "ok", message: "Job has no workspaces to repair.", repaired: 0 }),
            },
          ],
        };
      }

      const repaired: Array<{ index: number; uri: string; oldWorkspaceId?: string; newWorkspaceId: string }> = [];
      const errors: Array<{ index: number; uri: string; reason: string }> = [];
      const updatedWorkspaces: WorkspaceRef[] = [];

      for (let i = 0; i < job.workspaces.length; i++) {
        const wsRef = job.workspaces[i];

        // Check if the linked workspace exists in the DB
        if (wsRef.workspaceId) {
          const existing = await workspaceGet(wsRef.workspaceId);
          if (existing) {
            updatedWorkspaces.push(wsRef);
            continue;
          }
        }

        // Workspace is missing -- try to repair
        if (wsRef.provider !== "local" || !wsRef.uri) {
          errors.push({ index: i, uri: wsRef.uri || "(empty)", reason: "Non-local or empty URI, cannot auto-repair." });
          updatedWorkspaces.push(wsRef);
          continue;
        }

        // Check directory exists on disk
        try {
          const stat = await fs.stat(wsRef.uri);
          if (!stat.isDirectory()) {
            errors.push({ index: i, uri: wsRef.uri, reason: "Path exists but is not a directory." });
            updatedWorkspaces.push(wsRef);
            continue;
          }
        } catch {
          errors.push({ index: i, uri: wsRef.uri, reason: "Directory does not exist on disk." });
          updatedWorkspaces.push(wsRef);
          continue;
        }

        // Re-create workspace entry
        const ws = await ensureNamedWorkspaceForLocalPath({
          localPath: wsRef.uri,
          name: wsRef.label || job.title,
          description: `Workspace for job "${job.title}"`,
          isManual: false,
        });

        repaired.push({
          index: i,
          uri: wsRef.uri,
          oldWorkspaceId: wsRef.workspaceId,
          newWorkspaceId: ws.id,
        });

        updatedWorkspaces.push({ ...wsRef, workspaceId: ws.id });
      }

      // Save updated job if anything was repaired
      if (repaired.length > 0) {
        job.workspaces = updatedWorkspaces;
        job.updatedAt = new Date().toISOString();
        if ((await saveJob(job)) === false) {
          return toolRefusalResult("invalid_status", `Job ${jobId} has ended; nothing was changed.`);
        }
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: repaired.length > 0 ? "repaired" : errors.length > 0 ? "errors" : "ok",
                repaired: repaired.length,
                errors: errors.length,
                details: { repaired, errors },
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

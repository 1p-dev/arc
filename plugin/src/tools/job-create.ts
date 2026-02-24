import { randomUUID } from "crypto";
import { JobCreateInput } from "../tool-schemas.js";
import { listJobs, saveJob } from "../registry.js";
import { initLocalWorkspace } from "../workspace.js";
import type { Job, WorkspaceRef } from "../types.js";

export function createJobCreateTool() {
  return {
    name: "job_create",
    label: "Create Job",
    description: "Create a new job for coordinated agent work.",
    parameters: JobCreateInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        title: string;
        description: string;
        coordinator: { agentId: string; role: string; mode?: string };
        members: Array<{ agentId: string; role: string; capabilities?: string[] }>;
        config?: { planApproval?: boolean; maxSpawnDepth?: number; maxPingPongTurns?: number };
        workspace?: WorkspaceRef;
      };

      const existing = await listJobs();
      if (existing.some((j) => j.title === input.title)) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "job_exists", message: `A job titled "${input.title}" already exists.` }) }],
        };
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      const workspace = input.workspace
        ? input.workspace.provider === "local"
          ? await initLocalWorkspace(id, input.workspace.uri)
          : input.workspace
        : await initLocalWorkspace(id);

      const job: Job = {
        id,
        title: input.title,
        description: input.description,
        status: "active",
        createdAt: now,
        updatedAt: now,
        workspace,
        team: {
          coordinator: {
            agentId: input.coordinator.agentId,
            role: input.coordinator.role,
            mode: input.coordinator.mode === "delegate" ? "delegate" : "normal",
          },
          members: input.members,
          config: {
            planApproval: input.config?.planApproval ?? false,
            maxSpawnDepth: input.config?.maxSpawnDepth,
            maxPingPongTurns: input.config?.maxPingPongTurns,
          },
        },
        runs: [],
      };

      await saveJob(job);

      return {
        content: [{ type: "text", text: JSON.stringify(job, null, 2) }],
      };
    },
  };
}

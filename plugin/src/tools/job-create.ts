import { randomUUID } from "crypto";
import * as path from "path";
import { JobCreateInput, COORDINATOR_AGENT_ID } from "../tool-schemas.js";
import { listJobs, saveJob } from "../registry.js";
import { initLocalWorkspace } from "../workspace.js";
import type { Job, WorkspaceRef } from "../types.js";

export function createJobCreateTool(callerAgentId?: string, callerSessionKey?: string) {
  return {
    name: "job_create",
    label: "Create Job",
    description: "Create a new job for coordinated agent work.",
    parameters: JobCreateInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        title: string;
        description: string;
        members: Array<{ agentId: string; role: string; capabilities?: string[] }>;
        config?: {
          planApproval?: boolean;
          maxSpawnDepth?: number;
          maxPingPongTurns?: number;
          requirePlanning?: boolean;
        };
        workspaces?: WorkspaceRef[];
      };

      const existing = await listJobs();
      if (existing.some((j) => j.title === input.title)) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "job_exists", message: `A job titled "${input.title}" already exists.` }) }],
        };
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      const requested = input.workspaces?.length ? input.workspaces : [{ provider: "local", uri: "" } as WorkspaceRef];
      const primary = requested[0];
      const primaryWorkspace =
        primary.provider === "local"
          ? await initLocalWorkspace(id, primary.uri || undefined)
          : primary;
      const baseLocalUri = primaryWorkspace.provider === "local" ? primaryWorkspace.uri : undefined;

      const workspaces: WorkspaceRef[] = [];
      for (let index = 0; index < requested.length; index += 1) {
        const item = requested[index];
        if (item.provider === "local") {
          const explicitUri = typeof item.uri === "string" && item.uri.trim().length > 0;
          const autoUri = baseLocalUri ? path.join(baseLocalUri, `workspace-${index + 1}`) : undefined;
          const localJobId = explicitUri || autoUri ? id : `${id}-${index + 1}`;
          const ensured = await initLocalWorkspace(localJobId, explicitUri ? item.uri : index === 0 ? primaryWorkspace.uri : autoUri);
          workspaces.push({ ...ensured, mountPath: item.mountPath, label: item.label });
        } else {
          workspaces.push(item);
        }
      }

      const coordinationSessionKey = `agent:${COORDINATOR_AGENT_ID}:subagent:job-${id}-init`;

      const job: Job = {
        id,
        title: input.title,
        description: input.description,
        status: "active",
        createdAt: now,
        updatedAt: now,
        workspaces,
        team: {
          coordinator: {
            agentId: COORDINATOR_AGENT_ID,
            role: "coordinator",
            mode: "delegate",
            sessionKey: coordinationSessionKey,
          },
          members: input.members,
          config: {
            planApproval: input.config?.planApproval ?? false,
            maxSpawnDepth: input.config?.maxSpawnDepth,
            maxPingPongTurns: input.config?.maxPingPongTurns,
            requirePlanning: input.config?.requirePlanning ?? false,
          },
        },
        runs: [],
        createdByAgent: callerAgentId || undefined,
        createdBySession: callerSessionKey || undefined,
        plan: undefined,
        planUpdatedAt: undefined,
      };

      await saveJob(job);

      return {
        content: [{ type: "text", text: JSON.stringify({ ...job, coordinationSessionKey }, null, 2) }],
      };
    },
  };
}

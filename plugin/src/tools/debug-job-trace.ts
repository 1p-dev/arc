import { DebugJobTraceInput } from "../tool-schemas.js";
import { getJob, listRuns, listTasks, listActivities } from "../registry.js";
import {
  loadSessionStore,
  resolveSessionFile,
  analyseTranscriptTokens,
  readSystemPrompt,
  parseAgentIdFromKey,
  type SessionMeta,
  type TokenBreakdown,
} from "./debug-utils.js";

type SessionProbe = {
  sessionKey: string;
  source: string;
  agentId?: string;
  sessionId?: string;
  model?: string;
  label?: string;
  found: boolean;
  transcriptFile?: string;
  reportedTokens?: {
    input?: number;
    output?: number;
    total?: number;
    context?: number;
  };
  estimatedTokens?: TokenBreakdown;
  systemPromptPreview?: string;
  spawnedBy?: string;
  spawnDepth?: number;
  updatedAt?: string;
};

export function createDebugJobTraceTool() {
  return {
    name: "debug_job_trace",
    label: "Trace Job Execution",
    description:
      "Trace the complete execution of a job across all agent sessions. Shows the coordinator session, every task session, their relationships, token usage, and system prompt previews. This is the primary tool for understanding how a job was coordinated and where tokens were spent.",
    parameters: DebugJobTraceInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, includeTokenAnalysis, includeSystemPrompts } = params as {
        jobId: string;
        includeTokenAnalysis?: boolean;
        includeSystemPrompts?: boolean;
      };

      const job = await getJob(jobId);
      if (!job) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "not_found",
                message: `Job ${jobId} not found.`,
              }),
            },
          ],
        };
      }

      const runs = await listRuns(jobId);
      const tasks = await listTasks(jobId);
      const activities = await listActivities(jobId);
      const store = await loadSessionStore();

      // Collect all session keys associated with this job
      const sessionSources: Array<{ key: string; source: string }> = [];

      // Coordinator session
      const coordKey = job.team?.coordinator?.sessionKey;
      if (coordKey) {
        sessionSources.push({ key: coordKey, source: "coordinator" });
      }

      // Run coordinator sessions
      for (const run of runs) {
        if (run.coordinatorSessionKey) {
          sessionSources.push({
            key: run.coordinatorSessionKey,
            source: `run:${run.id} (order ${run.order ?? "?"}, status: ${run.status})`,
          });
        }
      }

      // Task sessions
      for (const task of tasks) {
        if (task.sessionKey) {
          sessionSources.push({
            key: task.sessionKey,
            source: `task:${task.id} "${task.title}" (assigned: ${task.assignedTo ?? "none"}, status: ${task.status})`,
          });
        }
      }

      // Deduplicate session keys
      const seen = new Set<string>();
      const uniqueSources = sessionSources.filter((s) => {
        if (seen.has(s.key)) return false;
        seen.add(s.key);
        return true;
      });

      // Probe each session
      const probes: SessionProbe[] = [];
      let totalReportedTokens = 0;
      let totalEstimatedTokens = 0;

      for (const { key, source } of uniqueSources) {
        const meta: SessionMeta | undefined = store[key];
        const probe: SessionProbe = {
          sessionKey: key,
          source,
          agentId: parseAgentIdFromKey(key),
          found: !!meta,
        };

        if (meta) {
          probe.sessionId = meta.sessionId;
          probe.model = meta.model;
          probe.label = meta.label ?? meta.displayName;
          probe.spawnedBy = meta.spawnedBy;
          probe.spawnDepth = meta.spawnDepth;
          probe.updatedAt = new Date(meta.updatedAt).toISOString();

          probe.reportedTokens = {
            input: meta.inputTokens,
            output: meta.outputTokens,
            total: meta.totalTokens,
            context: meta.contextTokens,
          };
          if (meta.totalTokens) totalReportedTokens += meta.totalTokens;

          if (includeTokenAnalysis || includeSystemPrompts) {
            const filePath = await resolveSessionFile(meta, key);
            if (filePath) {
              probe.transcriptFile = filePath;

              if (includeTokenAnalysis) {
                probe.estimatedTokens = await analyseTranscriptTokens(filePath);
                totalEstimatedTokens += probe.estimatedTokens.totalEstimated;
              }

              if (includeSystemPrompts) {
                const sysPrompt = await readSystemPrompt(filePath);
                if (sysPrompt) {
                  // Show first 500 chars as preview
                  probe.systemPromptPreview =
                    sysPrompt.length > 500
                      ? sysPrompt.slice(0, 500) + `... [${sysPrompt.length} chars total]`
                      : sysPrompt;
                }
              }
            }
          }
        }

        probes.push(probe);
      }

      // Build timeline from activities
      const timeline = activities
        .sort((a: any, b: any) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime())
        .slice(0, 100)
        .map((a: any) => ({
          time: a.timestamp,
          kind: a.kind,
          taskId: a.taskId,
          agentId: a.agent,
          message: a.message,
          sessionKey: a.sessionKey,
        }));

      const result = {
        job: {
          id: job.id,
          title: job.title,
          status: job.status,
          createdAt: job.createdAt,
          updatedAt: job.updatedAt,
          coordinator: job.team?.coordinator,
          memberCount: job.team?.members?.length ?? 0,
          members: job.team?.members?.map((m: any) => ({
            agentId: m.agentId,
            role: m.role,
          })),
        },
        summary: {
          totalSessions: probes.length,
          sessionsFound: probes.filter((p) => p.found).length,
          sessionsMissing: probes.filter((p) => !p.found).length,
          totalReportedTokens,
          ...(includeTokenAnalysis ? { totalEstimatedTokens } : {}),
          runCount: runs.length,
          taskCount: tasks.length,
          tasksByStatus: tasks.reduce(
            (acc: Record<string, number>, t: any) => {
              acc[t.status] = (acc[t.status] ?? 0) + 1;
              return acc;
            },
            {} as Record<string, number>,
          ),
        },
        runs: runs.map((r: any) => ({
          id: r.id,
          order: r.order,
          status: r.status,
          instruction: r.instruction,
          coordinatorSessionKey: r.coordinatorSessionKey,
          taskCount: tasks.filter((t: any) => t.runId === r.id).length,
        })),
        sessions: probes,
        timeline,
      };

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  };
}

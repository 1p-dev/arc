import { listActivities } from "../../jobs/store/activities.js";
import { getJob } from "../../jobs/store/jobs.js";
import { listRuns } from "../../jobs/store/runs.js";
import { listTasks } from "../../jobs/store/tasks.js";
import {
  loadSessionMetaPoint,
  resolveSessionFile,
  parseAgentIdFromKey,
  indexDeletedSessions,
  findDeletedTranscriptByTime,
  type SessionMeta,
  type DeletedSessionEntry,
} from "../../sessions/session-files.js";
import { analyseTranscriptTokens, readSystemPrompt, type TokenBreakdown } from "../../sessions/transcript-read.js";
import { DebugJobTraceInput } from "./registry/tool-schemas.js";

type SessionProbe = {
  sessionKey: string;
  source: string;
  agentId?: string;
  sessionId?: string;
  model?: string;
  label?: string;
  found: boolean;
  recoveredFromDeleted?: boolean;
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
    description: "Trace a job's execution across all agent sessions with token usage and relationships.",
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
      // Point reads for the job's own sessions (#735). This built a map of
      // EVERY session of EVERY agent and then indexed it by the handful of keys
      // this job touches. The keys are known before the read; `store` below is
      // filled in per key, after `uniqueSources` is settled.
      const store: Record<string, SessionMeta | undefined> = {};

      // Build a map of sessionKey -> activity timestamp for time-based matching
      // "session_linked" and "claimed" activities record when sessions were created
      const sessionTimestamps = new Map<string, number>();
      for (const a of activities as any[]) {
        if ((a.kind === "session_linked" || a.kind === "claimed") && a.sessionKey) {
          const ts = new Date(a.timestamp).getTime();
          if (!sessionTimestamps.has(a.sessionKey) || ts < sessionTimestamps.get(a.sessionKey)!) {
            sessionTimestamps.set(a.sessionKey, ts);
          }
        }
      }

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
        if (seen.has(s.key)) {
          return false;
        }
        seen.add(s.key);
        return true;
      });

      for (const { key } of uniqueSources) {
        store[key] = loadSessionMetaPoint(key);
      }

      // Pre-build deleted file indexes for agent dirs we'll need
      const deletedIndexCache = new Map<string, DeletedSessionEntry[]>();
      const agentDirsNeeded = new Set<string>();
      for (const { key } of uniqueSources) {
        if (!store[key]) {
          const agentDir = parseAgentIdFromKey(key);
          if (agentDir) {
            agentDirsNeeded.add(agentDir);
          }
        }
      }
      for (const agentDir of agentDirsNeeded) {
        deletedIndexCache.set(agentDir, await indexDeletedSessions(agentDir));
      }

      // Probe each session
      const probes: SessionProbe[] = [];
      let totalReportedTokens = 0;
      let totalCost = 0;

      for (const { key, source } of uniqueSources) {
        const meta: SessionMeta | undefined = store[key];
        const probe: SessionProbe = {
          sessionKey: key,
          source,
          agentId: parseAgentIdFromKey(key),
          found: false,
        };

        let filePath: string | null = null;

        if (meta) {
          // Session is still in the store (active/recent)
          probe.found = true;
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
          if (meta.totalTokens) {
            totalReportedTokens += meta.totalTokens;
          }

          filePath = await resolveSessionFile(meta, key);
        } else {
          // Session deleted from store -- try to recover from deleted files
          const agentDir = parseAgentIdFromKey(key);
          const activityTs = sessionTimestamps.get(key);

          if (agentDir && activityTs) {
            const deletedIdx = deletedIndexCache.get(agentDir);
            const match = await findDeletedTranscriptByTime(agentDir, activityTs, 30_000, deletedIdx);
            if (match) {
              probe.found = true;
              probe.recoveredFromDeleted = true;
              probe.sessionId = match.sessionId;
              filePath = match.filePath;
            }
          }
        }

        if (filePath) {
          probe.transcriptFile = filePath;

          if (includeTokenAnalysis) {
            probe.estimatedTokens = await analyseTranscriptTokens(filePath);
            totalReportedTokens += probe.estimatedTokens.totalTokens;
            totalCost += probe.estimatedTokens.totalCost;
          }

          if (includeSystemPrompts) {
            const sysPrompt = await readSystemPrompt(filePath);
            if (sysPrompt) {
              probe.systemPromptPreview =
                sysPrompt.length > 500 ? sysPrompt.slice(0, 500) + `... [${sysPrompt.length} chars total]` : sysPrompt;
            }
          }
        }

        probes.push(probe);
      }

      // Build timeline from activities
      const timeline = activities
        .toSorted((a: any, b: any) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime())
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
          sessionsRecoveredFromDeleted: probes.filter((p) => p.recoveredFromDeleted).length,
          sessionsMissing: probes.filter((p) => !p.found).length,
          totalReportedTokens,
          ...(includeTokenAnalysis ? { totalCost } : {}),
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

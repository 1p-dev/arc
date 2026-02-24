import { randomUUID } from "crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { createOrchestrationService } from "./src/orchestrator.js";
import {
  appendActivity,
  buildActivity,
  getJob,
  listActivities,
  listJobs,
  listMessages,
  listRuns,
  listTasks,
  saveJob,
  saveMessages,
  saveRuns,
  saveTasks,
} from "./src/registry.js";
import { buildJobResumePrompt, buildJobSystemPrompt } from "./src/job-prompt.js";

// Tool factories
import { createJobCreateTool } from "./src/tools/job-create.js";
import { createJobListTool } from "./src/tools/job-list.js";
import { createJobStatusTool } from "./src/tools/job-status.js";
import { createJobRunTool } from "./src/tools/job-run.js";
import { createTaskAddTool } from "./src/tools/task-add.js";
import { createTaskAttachTool } from "./src/tools/task-attach.js";
import { createTaskApprovePlanTool } from "./src/tools/task-approve-plan.js";
import { createTaskClaimTool } from "./src/tools/task-claim.js";
import { createTaskCompleteTool } from "./src/tools/task-complete.js";
import { createTaskFailTool } from "./src/tools/task-fail.js";
import { createTaskLinkSessionTool } from "./src/tools/task-link-session.js";
import { createTaskLogTool } from "./src/tools/task-log.js";
import { createTaskRejectPlanTool } from "./src/tools/task-reject-plan.js";
import { createTaskRetryTool } from "./src/tools/task-retry.js";
import { createTaskSubmitPlanTool } from "./src/tools/task-submit-plan.js";
import { createTeammateBroadcastTool } from "./src/tools/teammate-broadcast.js";
import { createTeammateInboxTool } from "./src/tools/teammate-inbox.js";
import { createTeammateMessageTool } from "./src/tools/teammate-message.js";
import { jobsHttpHandler } from "./src/http-handler.js";
import type { Run, Task } from "./src/types.js";
import {
  listWorkspaceDirectory,
  initLocalWorkspace,
  readWorkspaceFileForDownload,
  searchWorkspace,
  writeWorkspaceFileFromBase64,
} from "./src/workspace.js";

function deriveRunStatus(run: Run, tasks: Task[]): Run["status"] {
  const runTasks = tasks.filter((task) => task.runId === run.id);
  if (runTasks.length === 0) return "pending";
  if (runTasks.every((task) => task.status === "done")) return "done";
  if (runTasks.some((task) => ["planning", "approved", "claimed"].includes(task.status))) return "active";
  if (runTasks.some((task) => task.status === "failed")) return "failed";
  return "pending";
}

function workspaceErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "workspace_operation_failed";
  switch (error.message) {
    case "invalid_workspace_path":
      return "Invalid workspace path.";
    case "workspace_path_not_directory":
      return "Requested path is not a directory.";
    case "workspace_path_not_file":
      return "Requested path is not a file.";
    case "workspace_file_too_large":
      return "File is too large to download via API.";
    case "workspace_upload_too_large":
      return "File is too large to upload via API.";
    case "workspace_file_exists":
      return "Target file already exists.";
    case "invalid_workspace_config":
      return "Workspace configuration is invalid for this job.";
    default:
      if (error.message.startsWith("unsupported_workspace_provider:")) {
        return `Unsupported workspace provider: ${error.message.split(":")[1] ?? "unknown"}`;
      }
      return error.message || "workspace_operation_failed";
  }
}

async function ensureJobWorkspace(job: any): Promise<{ provider: string; uri: string; mountPath?: string }> {
  let workspace = job.workspace as { provider?: string; uri?: string; mountPath?: string } | undefined;
  let changed = false;

  if (!workspace || typeof workspace !== "object") {
    workspace = await initLocalWorkspace(job.id);
    changed = true;
  } else if (workspace.provider === "local") {
    const uri = typeof workspace.uri === "string" && workspace.uri.trim().length > 0 ? workspace.uri : undefined;
    const ensured = await initLocalWorkspace(job.id, uri);
    workspace = { ...workspace, ...ensured };
    if (!uri) changed = true;
  } else {
    if (typeof workspace.provider !== "string" || typeof workspace.uri !== "string" || workspace.uri.trim().length === 0) {
      throw new Error("invalid_workspace_config");
    }
  }

  if (changed) {
    job.workspace = workspace;
    job.updatedAt = new Date().toISOString();
    await saveJob(job);
  }

  return workspace as { provider: string; uri: string; mountPath?: string };
}

const teamOrchestration = {
  id: "team-orchestration",
  name: "Job Orchestration",
  description: "First-class job coordination with task lists, runs, and messaging",
  version: "0.1.0",
  configSchema: emptyPluginConfigSchema(),

  register(api: OpenClawPluginApi) {
    api.registerService(createOrchestrationService());

    // --- Agent tools ---
    api.registerTool((_ctx: any) => createJobCreateTool());
    api.registerTool((_ctx: any) => createJobListTool());
    api.registerTool((_ctx: any) => createJobStatusTool());
    api.registerTool((ctx: any) => createJobRunTool(ctx.config?.agents?.defaults?.subagents?.maxSpawnDepth));
    api.registerTool((ctx: any) => createTaskAddTool(ctx.agentId));
    api.registerTool((ctx: any) => createTaskClaimTool(ctx.agentId, ctx.sessionKey));
    api.registerTool((_ctx: any) => createTaskCompleteTool());
    api.registerTool((_ctx: any) => createTaskFailTool());

    api.registerTool((ctx: any) => createTeammateMessageTool(ctx.agentId));
    api.registerTool((ctx: any) => createTeammateBroadcastTool(ctx.agentId));
    api.registerTool((ctx: any) => createTeammateInboxTool(ctx.agentId));

    api.registerTool((ctx: any) => createTaskSubmitPlanTool(ctx.agentId));
    api.registerTool((ctx: any) => createTaskApprovePlanTool(ctx.agentId));
    api.registerTool((ctx: any) => createTaskRejectPlanTool(ctx.agentId));

    api.registerTool((ctx: any) => createTaskLogTool(ctx.agentId));
    api.registerTool((ctx: any) => createTaskAttachTool(ctx.agentId));
    api.registerTool((ctx: any) => createTaskLinkSessionTool(ctx.agentId, ctx.sessionKey));
    api.registerTool((ctx: any) => createTaskRetryTool(ctx.agentId));

    api.registerHttpHandler(jobsHttpHandler);

    api.on("before_prompt_build", async (_event: any, ctx: any) => {
      const jobs = await listJobs();
      if (jobs.length === 0) return;

      const agentId = ctx.agentId ?? "unknown";
      const relevantJobs = jobs.filter(
        (job) =>
          job.team.coordinator.agentId === agentId ||
          job.team.members.some((member) => member.agentId === agentId),
      );
      if (relevantJobs.length === 0) return;

      const sections: string[] = [
        "## Job System",
        "",
        "You are part of a job coordination system. Use the job tools to collaborate.",
        "",
        "CRITICAL -- SYSTEM ERRORS: If you encounter a system-level error (pairing failure, connection error, configuration problem, missing tools, authentication issue, or infrastructure problem) that you cannot fix yourself, call `task_fail` immediately with a clear description and STOP. Do not retry blindly. Only attempt recovery if you have a concrete fix.",
        "",
      ];

      for (const job of relevantJobs) {
        const tasks = await listTasks(job.id);
        const myTasks = tasks.filter((task) => task.assignedTo === agentId);
        const pendingCount = tasks.filter((task) => task.status === "pending").length;
        const inProgressCount = tasks.filter((task) => ["planning", "approved", "claimed"].includes(task.status)).length;
        const doneCount = tasks.filter((task) => task.status === "done").length;
        const isCoordinator = job.team.coordinator.agentId === agentId;

        sections.push(`### Job: ${job.title} (ID: ${job.id})`);
        sections.push(`Role: ${isCoordinator ? `coordinator (${job.team.coordinator.role})` : job.team.members.find((member) => member.agentId === agentId)?.role ?? "member"}`);
        sections.push(`Tasks: ${pendingCount} pending, ${inProgressCount} in progress, ${doneCount} done`);

        if (myTasks.length > 0) {
          sections.push("");
          sections.push("Your assigned tasks:");
          for (const task of myTasks) {
            sections.push(`- [${task.status}] ${task.title} (ID: ${task.id}, Run: ${task.runId})`);
          }
        }

        if (isCoordinator) {
          sections.push("");
          const isDedicatedJobSession = ctx.sessionKey && /^agent:[^:]+:subagent:job-/.test(ctx.sessionKey);
          if (isDedicatedJobSession) {
            sections.push("As coordinator, use the delegation workflow: task_claim -> sessions_spawn (include taskId+jobId+runId and task_complete/task_fail instruction) -> task_link_session. After each announcement, call job_status and proceed to the next task. Do NOT stop until all tasks are done. Use task_retry to re-queue failed tasks.");
          } else {
            sections.push("IMPORTANT: You are in the main chat thread. Do NOT claim or work on tasks directly here. Instead, use `job_run` to get the coordinator prompt, then call `sessions_spawn` targeting the coordinator agent with that prompt. This runs the job in a dedicated background session with orchestration coverage.");
          }
          sections.push("To report issues needing human attention, use teammate_message with toAgentId: \"operator\".");
        } else {
          sections.push("");
          sections.push("TASK COMPLETION OBLIGATION: When you are given a task with taskId and jobId, you MUST call `task_complete(taskId, jobId, result)` when finished, or `task_fail(taskId, jobId, reason)` if you cannot complete it.");
        }

        sections.push("");
      }

      sections.push("Available job tools: job_create, job_list, job_status, job_run, task_add, task_claim, task_complete, task_fail, task_retry, task_log, task_attach, task_link_session, teammate_message, teammate_broadcast, teammate_inbox, task_submit_plan, task_approve_plan, task_reject_plan");

      return { prependContext: sections.join("\n") };
    });

    // --- Gateway methods ---
    api.registerGatewayMethod("job.ping", async ({ respond }: any) => {
      const jobs = await listJobs();
      respond(true, { ok: true, jobCount: jobs.length });
    });

    api.registerGatewayMethod("job.list", async ({ respond }: any) => {
      const jobs = await listJobs();
      respond(true, jobs);
    });

    api.registerGatewayMethod("job.get", async ({ params, respond }: any) => {
      const { jobId } = params as { jobId: string };
      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found" });
        return;
      }
      await ensureJobWorkspace(job);

      const tasks = await listTasks(jobId);
      const messages = await listMessages(jobId);
      const runs = await listRuns(jobId);
      const runsById = new Map(runs.map((run) => [run.id, run]));
      const orderedRuns = job.runs
        .map((runId) => runsById.get(runId))
        .filter((run): run is Run => Boolean(run))
        .map((run) => ({ ...run, status: deriveRunStatus(run, tasks) }));

      respond(true, { job, tasks, messages: messages.slice(-50), runs: orderedRuns });
    });

    api.registerGatewayMethod("job.runs", async ({ params, respond }: any) => {
      const { jobId } = params as { jobId: string };
      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found" });
        return;
      }

      const tasks = await listTasks(jobId);
      const runs = await listRuns(jobId);
      const runsById = new Map(runs.map((run) => [run.id, run]));
      const orderedRuns = job.runs
        .map((runId) => runsById.get(runId))
        .filter((run): run is Run => Boolean(run))
        .map((run) => ({ ...run, status: deriveRunStatus(run, tasks) }));

      respond(true, orderedRuns);
    });

    api.registerGatewayMethod("job.workspace.list", async ({ params, respond }: any) => {
      const { jobId, path, includeHidden } = params as {
        jobId: string;
        path?: string;
        includeHidden?: boolean;
      };

      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found", message: `Job ${jobId} not found.` });
        return;
      }

      try {
        const workspace = await ensureJobWorkspace(job);
        const result = await listWorkspaceDirectory(workspace, path, includeHidden === true);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("job.workspace.search", async ({ params, respond }: any) => {
      const { jobId, query, path, limit } = params as {
        jobId: string;
        query: string;
        path?: string;
        limit?: number;
      };

      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found", message: `Job ${jobId} not found.` });
        return;
      }

      try {
        const workspace = await ensureJobWorkspace(job);
        const result = await searchWorkspace(workspace, query, path, limit ?? 100);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("job.workspace.download", async ({ params, respond }: any) => {
      const { jobId, path } = params as { jobId: string; path: string };

      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found", message: `Job ${jobId} not found.` });
        return;
      }

      try {
        const workspace = await ensureJobWorkspace(job);
        const result = await readWorkspaceFileForDownload(workspace, path);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("job.workspace.upload", async ({ params, respond }: any) => {
      const { jobId, path, contentBase64, overwrite } = params as {
        jobId: string;
        path: string;
        contentBase64: string;
        overwrite?: boolean;
      };

      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found", message: `Job ${jobId} not found.` });
        return;
      }

      try {
        const workspace = await ensureJobWorkspace(job);
        const result = await writeWorkspaceFileFromBase64(
          workspace,
          path,
          contentBase64,
          overwrite !== false,
        );
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("job.tasks", async ({ params, respond }: any) => {
      const { jobId } = params as { jobId: string };
      const tasks = await listTasks(jobId);
      respond(true, tasks);
    });

    api.registerGatewayMethod("job.messages", async ({ params, respond }: any) => {
      const { jobId, limit } = params as { jobId: string; limit?: number };
      const msgs = await listMessages(jobId);
      respond(true, msgs.slice(-(limit ?? 50)));
    });

    api.registerGatewayMethod("job.activities", async ({ params, respond }: any) => {
      const { jobId, taskId, limit } = params as { jobId: string; taskId?: string; limit?: number };
      let activities = await listActivities(jobId);
      if (taskId) activities = activities.filter((activity) => activity.taskId === taskId);
      respond(true, activities.slice(-(limit ?? 100)));
    });

    api.registerGatewayMethod("job.taskDetail", async ({ params, respond }: any) => {
      const { jobId, taskId } = params as { jobId: string; taskId: string };
      const tasks = await listTasks(jobId);
      const task = tasks.find((candidate) => candidate.id === taskId);
      if (!task) {
        respond(false, { error: "not_found" });
        return;
      }

      const activities = (await listActivities(jobId)).filter((activity) => activity.taskId === taskId);
      respond(true, { task, activities });
    });

    api.registerGatewayMethod("job.approvePlan", async ({ params, respond }: any) => {
      const { taskId, jobId, notes } = params as { taskId: string; jobId: string; notes?: string };
      const tasks = await listTasks(jobId);
      const task = tasks.find((candidate) => candidate.id === taskId);
      if (!task || task.status !== "planning") {
        respond(false, { error: "invalid", message: "Task not found or not in planning status." });
        return;
      }

      task.status = "approved";
      task.planApprovedBy = "operator";
      await saveTasks(jobId, tasks);
      await appendActivity(jobId, buildActivity(jobId, taskId, "plan_approved", "operator", task.title));

      if (notes && task.assignedTo) {
        const msg = {
          id: randomUUID(),
          jobId,
          fromAgentId: "operator",
          toAgentId: task.assignedTo,
          subject: `Plan approved: ${task.title}`,
          body: `Your plan has been approved by the operator.\n\nNotes: ${notes}`,
          sentAt: new Date().toISOString(),
          readBy: [] as string[],
        };

        const msgs = await listMessages(jobId);
        msgs.push(msg);
        await saveMessages(jobId, msgs);
      }

      respond(true, { approved: true, taskId });
    });

    api.registerGatewayMethod("job.rejectPlan", async ({ params, respond }: any) => {
      const { taskId, jobId, reason } = params as { taskId: string; jobId: string; reason: string };
      const tasks = await listTasks(jobId);
      const task = tasks.find((candidate) => candidate.id === taskId);
      if (!task || task.status !== "planning") {
        respond(false, { error: "invalid", message: "Task not found or not in planning status." });
        return;
      }

      const submitter = task.assignedTo;
      task.status = "pending";
      task.plan = undefined;
      task.assignedTo = undefined;
      await saveTasks(jobId, tasks);
      await appendActivity(jobId, buildActivity(jobId, taskId, "plan_rejected", "operator", reason.slice(0, 120)));

      if (submitter) {
        const msg = {
          id: randomUUID(),
          jobId,
          fromAgentId: "operator",
          toAgentId: submitter,
          subject: `Plan rejected: ${task.title}`,
          body: `Your plan was rejected by the operator.\n\nReason: ${reason}`,
          sentAt: new Date().toISOString(),
          readBy: [] as string[],
        };

        const msgs = await listMessages(jobId);
        msgs.push(msg);
        await saveMessages(jobId, msgs);
      }

      respond(true, { rejected: true, taskId });
    });

    api.registerGatewayMethod("job.retryTask", async ({ params, respond }: any) => {
      const { taskId, jobId, reason } = params as { taskId: string; jobId: string; reason?: string };
      const tasks = await listTasks(jobId);
      const task = tasks.find((candidate) => candidate.id === taskId);
      if (!task) {
        respond(false, { error: "not_found", message: `Task ${taskId} not found.` });
        return;
      }

      if (task.status === "done") {
        respond(false, { error: "invalid", message: "Cannot retry a completed task." });
        return;
      }

      const failureResult = task.result;
      const previousAssignee = task.assignedTo;

      const hadApprovedPlan = task.plan && task.planApprovedBy;
      task.status = hadApprovedPlan ? "approved" : "pending";
      task.assignedTo = undefined;
      task.claimedAt = undefined;
      task.completedAt = undefined;
      task.sessionKey = undefined;
      task.result = undefined;

      await saveTasks(jobId, tasks);
      await appendActivity(jobId, buildActivity(jobId, taskId, "escalated", "operator", reason ?? "Escalated from UI"));

      const job = await getJob(jobId);
      if (job) {
        const msg = {
          id: randomUUID(),
          jobId,
          fromAgentId: "operator",
          toAgentId: job.team.coordinator.agentId,
          subject: `Escalated: ${task.title}`,
          body: [
            `Task "${task.title}" (${taskId}) has been escalated for re-evaluation.`,
            reason ? `Reason: ${reason}` : "",
            failureResult ? `Previous result: ${failureResult}` : "",
            previousAssignee ? `Previously assigned to: ${previousAssignee}` : "",
            `The task is now ${task.status} and ready to be re-assigned.`,
          ].filter(Boolean).join("\n\n"),
          sentAt: new Date().toISOString(),
          readBy: [] as string[],
        };

        const msgs = await listMessages(jobId);
        msgs.push(msg);
        await saveMessages(jobId, msgs);
      }

      const pendingTasks = tasks.filter((candidate) => ["pending", "approved"].includes(candidate.status));
      if (job) await ensureJobWorkspace(job);
      const resumePrompt = job ? buildJobResumePrompt(job, pendingTasks) : undefined;

      let sessionKey: string | undefined;
      if (job) {
        sessionKey = `agent:${job.team.coordinator.agentId}:subagent:job-${jobId}-${randomUUID()}`;
        job.team.coordinator.sessionKey = sessionKey;
        job.updatedAt = new Date().toISOString();
        await saveJob(job);
      }

      respond(true, {
        retried: true,
        taskId,
        newStatus: task.status,
        coordinatorAgentId: job?.team.coordinator.agentId,
        resumePrompt,
        sessionKey,
      });
    });

    api.registerGatewayMethod("job.operatorInbox", async ({ params, respond }: any) => {
      const { limit } = params as { limit?: number };
      const jobs = await listJobs();
      const allOperatorMessages: Array<{
        id: string;
        jobId: string;
        fromAgentId: string;
        toAgentId?: string;
        subject?: string;
        body: string;
        sentAt: string;
        readBy: string[];
      }> = [];

      for (const job of jobs) {
        const msgs = await listMessages(job.id);
        const operatorMsgs = msgs.filter(
          (msg) => msg.toAgentId === "operator" && !msg.readBy.includes("operator"),
        );
        allOperatorMessages.push(...operatorMsgs);
      }

      allOperatorMessages.sort((a, b) => b.sentAt.localeCompare(a.sentAt));
      respond(true, allOperatorMessages.slice(0, limit ?? 50));
    });

    api.registerGatewayMethod("job.operatorMarkRead", async ({ params, respond }: any) => {
      const { messageIds } = params as { messageIds: string[] };
      const jobs = await listJobs();

      let marked = 0;
      for (const job of jobs) {
        const msgs = await listMessages(job.id);
        let changed = false;
        for (const msg of msgs) {
          if (messageIds.includes(msg.id) && !msg.readBy.includes("operator")) {
            msg.readBy.push("operator");
            changed = true;
            marked += 1;
          }
        }

        if (changed) {
          await saveMessages(job.id, msgs);
        }
      }

      respond(true, { marked });
    });

    api.registerGatewayMethod("job.run", async ({ params, respond }: any) => {
      const { jobId, task, strategy } = params as { jobId: string; task: string; strategy?: string };
      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found" });
        return;
      }
      await ensureJobWorkspace(job);

      const runs = await listRuns(jobId);

      // Dedup: if a run with the same instruction was created in the last 60s, reuse it
      const recent = runs.find(
        (r) =>
          r.instruction === task &&
          Date.now() - new Date(r.createdAt).getTime() < 60_000,
      );

      let run: Run;
      if (recent) {
        run = recent;
      } else {
        run = {
          id: randomUUID(),
          jobId,
          instruction: task,
          createdAt: new Date().toISOString(),
          status: "active",
          tasks: [],
        };
        runs.push(run);
        await saveRuns(jobId, runs);
        job.runs.push(run.id);
      }

      const prompt = buildJobSystemPrompt(job, run, strategy ?? "captain");

      const sessionKey = `agent:${job.team.coordinator.agentId}:subagent:job-${jobId}-${randomUUID()}`;
      job.team.coordinator.sessionKey = sessionKey;
      job.updatedAt = new Date().toISOString();
      await saveJob(job);

      respond(true, {
        coordinatorAgentId: job.team.coordinator.agentId,
        prompt,
        sessionKey,
        runId: run.id,
      });
    });

    api.registerGatewayMethod("job.healthCheck", async ({ respond }: any) => {
      const jobs = await listJobs();
      const alerts: Array<{
        jobId: string;
        jobTitle: string;
        coordinatorAgentId: string;
        resumePrompt: string;
        sessionKey: string;
        reason: string;
      }> = [];

      for (const job of jobs) {
        if (!job.orchestrator?.needsResume) continue;
        await ensureJobWorkspace(job);

        const reason = job.orchestrator.needsResumeReason ?? "Unknown";
        const tasks = await listTasks(job.id);
        const pendingTasks = tasks.filter((task) => ["pending", "approved"].includes(task.status));
        const resumePrompt = buildJobResumePrompt(job, pendingTasks);

        const sessionKey = `agent:${job.team.coordinator.agentId}:subagent:job-${job.id}-${randomUUID()}`;
        job.team.coordinator.sessionKey = sessionKey;

        job.orchestrator = {
          ...job.orchestrator,
          needsResume: false,
          lastResumedAt: new Date().toISOString(),
          resumeAttempts: (job.orchestrator.resumeAttempts ?? 0) + 1,
        };
        job.updatedAt = new Date().toISOString();
        await saveJob(job);

        alerts.push({
          jobId: job.id,
          jobTitle: job.title,
          coordinatorAgentId: job.team.coordinator.agentId,
          resumePrompt,
          sessionKey,
          reason,
        });
      }

      respond(true, { alerts });
    });
  },
};

export default teamOrchestration;

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { createTeamService } from "./src/service.js";
import { listTeams, getTeam, listTasks, saveTasks, listMessages, saveMessages, listActivities, appendActivity, buildActivity } from "./src/registry.js";

// Tool factories
import { createTeamCreateTool } from "./src/tools/team-create.js";
import { createTeamListTool } from "./src/tools/team-list.js";
import { createTeamStatusTool } from "./src/tools/team-status.js";
import { createTeamRunTool } from "./src/tools/team-run.js";
import { createTaskAddTool } from "./src/tools/task-add.js";
import { createTaskClaimTool } from "./src/tools/task-claim.js";
import { createTaskCompleteTool } from "./src/tools/task-complete.js";
import { createTaskFailTool } from "./src/tools/task-fail.js";
import { createTeammateMessageTool } from "./src/tools/teammate-message.js";
import { createTeammateBroadcastTool } from "./src/tools/teammate-broadcast.js";
import { createTeammateInboxTool } from "./src/tools/teammate-inbox.js";
import { createTaskSubmitPlanTool } from "./src/tools/task-submit-plan.js";
import { createTaskApprovePlanTool } from "./src/tools/task-approve-plan.js";
import { createTaskRejectPlanTool } from "./src/tools/task-reject-plan.js";
import { createTaskLogTool } from "./src/tools/task-log.js";
import { createTaskAttachTool } from "./src/tools/task-attach.js";
import { createTaskLinkSessionTool } from "./src/tools/task-link-session.js";
import { createTaskRetryTool } from "./src/tools/task-retry.js";
import { teamsHttpHandler } from "./src/http-handler.js";

const teamOrchestration = {
  id: "team-orchestration",
  name: "Team Orchestration",
  description: "First-class agent team coordination with task lists and messaging",
  version: "0.1.0",
  configSchema: emptyPluginConfigSchema(),

  register(api: OpenClawPluginApi) {
    // Background service -- ensures storage directory exists
    api.registerService(createTeamService());

    // --- Agent tools (factory pattern for agentId access) ---
    api.registerTool((ctx) => createTeamCreateTool());
    api.registerTool((ctx) => createTeamListTool());
    api.registerTool((ctx) => createTeamStatusTool());
    api.registerTool((ctx) => createTeamRunTool());
    api.registerTool((ctx) => createTaskAddTool(ctx.agentId));
    api.registerTool((ctx) => createTaskClaimTool(ctx.agentId, ctx.sessionKey));
    api.registerTool((ctx) => createTaskCompleteTool());
    api.registerTool((ctx) => createTaskFailTool());

    // --- Mailbox tools ---
    api.registerTool((ctx) => createTeammateMessageTool(ctx.agentId));
    api.registerTool((ctx) => createTeammateBroadcastTool(ctx.agentId));
    api.registerTool((ctx) => createTeammateInboxTool(ctx.agentId));

    // --- Plan approval tools ---
    api.registerTool((ctx) => createTaskSubmitPlanTool(ctx.agentId));
    api.registerTool((ctx) => createTaskApprovePlanTool(ctx.agentId));
    api.registerTool((ctx) => createTaskRejectPlanTool(ctx.agentId));

    // --- Work visibility tools ---
    api.registerTool((ctx) => createTaskLogTool(ctx.agentId));
    api.registerTool((ctx) => createTaskAttachTool(ctx.agentId));
    api.registerTool((ctx) => createTaskLinkSessionTool(ctx.agentId, ctx.sessionKey));
    api.registerTool((ctx) => createTaskRetryTool(ctx.agentId));

    // --- HTTP handler (serves UI dashboard) ---
    api.registerHttpHandler(teamsHttpHandler);

    // --- Prompt injection: tell every agent about the team system ---
    api.on("before_prompt_build", async (_event, ctx) => {
      const teams = await listTeams();
      if (teams.length === 0) return;

      const agentId = ctx.agentId ?? "unknown";
      const relevantTeams = teams.filter(
        (t) =>
          t.coordinator.agentId === agentId ||
          t.members.some((m) => m.agentId === agentId),
      );
      if (relevantTeams.length === 0) return;

      const sections: string[] = [
        "## Team System",
        "",
        "You are part of a team coordination system. Use the team tools to collaborate.",
        "",
        "CRITICAL -- SYSTEM ERRORS: If you encounter a system-level error (pairing failure, connection error, configuration problem, missing tools, authentication issue, or infrastructure problem) that you cannot fix yourself, call `task_fail` immediately with a clear description and STOP. Do not retry blindly -- if the error is not something you can resolve (e.g. a missing API key, a service that is down, a pairing issue), report it and halt. Retrying wastes resources and obscures the real problem. Only attempt recovery if you have a concrete fix.",
        "",
      ];

      for (const team of relevantTeams) {
        const tasks = await listTasks(team.id);
        const myTasks = tasks.filter((t) => t.assignedTo === agentId);
        const pendingCount = tasks.filter((t) => t.status === "pending").length;
        const inProgressCount = tasks.filter((t) => ["planning", "approved", "claimed"].includes(t.status)).length;
        const doneCount = tasks.filter((t) => t.status === "done").length;
        const isCoordinator = team.coordinator.agentId === agentId;

        sections.push(`### Team: ${team.name} (ID: ${team.id})`);
        sections.push(`Role: ${isCoordinator ? `coordinator (${team.coordinator.role})` : team.members.find((m) => m.agentId === agentId)?.role ?? "member"}`);
        sections.push(`Tasks: ${pendingCount} pending, ${inProgressCount} in progress, ${doneCount} done`);

        if (myTasks.length > 0) {
          sections.push("");
          sections.push("Your assigned tasks:");
          for (const t of myTasks) {
            sections.push(`- [${t.status}] ${t.title} (ID: ${t.id})`);
          }
        }

        if (isCoordinator) {
          sections.push("");
          sections.push("As coordinator, use the delegation workflow: task_claim -> sessions_spawn -> task_link_session -> task_complete/task_fail when the agent reports back. Use task_retry to re-queue a failed task for re-assignment.");
          sections.push("To report issues needing human attention, use teammate_message with toAgentId: \"operator\".");
        }

        sections.push("");
      }

      sections.push("Available team tools: team_create, team_list, team_status, team_run, task_add, task_claim, task_complete, task_fail, task_retry, task_log, task_attach, task_link_session, teammate_message, teammate_broadcast, teammate_inbox, task_submit_plan, task_approve_plan, task_reject_plan");

      return { prependContext: sections.join("\n") };
    });

    // --- Gateway methods (callable from UI over WS) ---
    api.registerGatewayMethod("team.ping", async ({ respond }) => {
      const teams = await listTeams();
      respond(true, { ok: true, teamCount: teams.length });
    });

    api.registerGatewayMethod("team.list", async ({ respond }) => {
      const teams = await listTeams();
      respond(true, teams);
    });

    api.registerGatewayMethod("team.get", async ({ params, respond }) => {
      const { teamId } = params as { teamId: string };
      const team = await getTeam(teamId);
      if (!team) { respond(false, { error: "not_found" }); return; }
      const tasks = await listTasks(teamId);
      const messages = await listMessages(teamId);
      respond(true, { team, tasks, messages: messages.slice(-50) });
    });

    api.registerGatewayMethod("team.tasks", async ({ params, respond }) => {
      const { teamId } = params as { teamId: string };
      const tasks = await listTasks(teamId);
      respond(true, tasks);
    });

    api.registerGatewayMethod("team.messages", async ({ params, respond }) => {
      const { teamId, limit } = params as { teamId: string; limit?: number };
      const msgs = await listMessages(teamId);
      respond(true, msgs.slice(-(limit ?? 50)));
    });

    api.registerGatewayMethod("team.activities", async ({ params, respond }) => {
      const { teamId, taskId, limit } = params as { teamId: string; taskId?: string; limit?: number };
      let activities = await listActivities(teamId);
      if (taskId) activities = activities.filter((a) => a.taskId === taskId);
      respond(true, activities.slice(-(limit ?? 100)));
    });

    api.registerGatewayMethod("team.taskDetail", async ({ params, respond }) => {
      const { teamId, taskId } = params as { teamId: string; taskId: string };
      const tasks = await listTasks(teamId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) { respond(false, { error: "not_found" }); return; }
      const activities = (await listActivities(teamId)).filter((a) => a.taskId === taskId);
      respond(true, { task, activities });
    });

    // Plan approval from UI (human operator -- no agent identity)
    api.registerGatewayMethod("team.approvePlan", async ({ params, respond }) => {
      const { taskId, teamId, notes } = params as { taskId: string; teamId: string; notes?: string };
      const tasks = await listTasks(teamId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task || task.status !== "planning") {
        respond(false, { error: "invalid", message: "Task not found or not in planning status." });
        return;
      }
      task.status = "approved";
      task.planApprovedBy = "operator";
      await saveTasks(teamId, tasks);
      await appendActivity(teamId, buildActivity(teamId, taskId, "plan_approved", "operator", task.title));

      if (notes && task.assignedTo) {
        const { randomUUID } = await import("crypto");
        const msg = {
          id: randomUUID(),
          teamId,
          fromAgentId: "operator",
          toAgentId: task.assignedTo,
          subject: `Plan approved: ${task.title}`,
          body: `Your plan has been approved by the operator.\n\nNotes: ${notes}`,
          sentAt: new Date().toISOString(),
          readBy: [] as string[],
        };
        const msgs = await listMessages(teamId);
        msgs.push(msg);
        await saveMessages(teamId, msgs);
      }

      respond(true, { approved: true, taskId });
    });

    api.registerGatewayMethod("team.rejectPlan", async ({ params, respond }) => {
      const { taskId, teamId, reason } = params as { taskId: string; teamId: string; reason: string };
      const tasks = await listTasks(teamId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task || task.status !== "planning") {
        respond(false, { error: "invalid", message: "Task not found or not in planning status." });
        return;
      }
      const submitter = task.assignedTo;
      task.status = "pending";
      task.plan = undefined;
      task.assignedTo = undefined;
      await saveTasks(teamId, tasks);
      await appendActivity(teamId, buildActivity(teamId, taskId, "plan_rejected", "operator", reason.slice(0, 120)));

      if (submitter) {
        const { randomUUID } = await import("crypto");
        const msg = {
          id: randomUUID(),
          teamId,
          fromAgentId: "operator",
          toAgentId: submitter,
          subject: `Plan rejected: ${task.title}`,
          body: `Your plan was rejected by the operator.\n\nReason: ${reason}`,
          sentAt: new Date().toISOString(),
          readBy: [] as string[],
        };
        const msgs = await listMessages(teamId);
        msgs.push(msg);
        await saveMessages(teamId, msgs);
      }

      respond(true, { rejected: true, taskId });
    });

    api.registerGatewayMethod("team.retryTask", async ({ params, respond }) => {
      const { taskId, teamId, reason } = params as { taskId: string; teamId: string; reason?: string };
      const tasks = await listTasks(teamId);
      const task = tasks.find((t) => t.id === taskId);
      if (!task) {
        respond(false, { error: "not_found", message: `Task ${taskId} not found.` });
        return;
      }
      if (task.status === "done") {
        respond(false, { error: "invalid", message: "Cannot retry a completed task." });
        return;
      }

      // Capture failure context before resetting
      const failureResult = task.result;
      const previousAssignee = task.assignedTo;

      const hadApprovedPlan = task.plan && task.planApprovedBy;
      task.status = hadApprovedPlan ? "approved" : "pending";
      task.assignedTo = undefined;
      task.claimedAt = undefined;
      task.completedAt = undefined;
      task.sessionKey = undefined;
      task.result = undefined;

      await saveTasks(teamId, tasks);
      await appendActivity(teamId, buildActivity(teamId, taskId, "escalated", "operator", reason ?? "Escalated from UI"));

      // Send escalation message to coordinator
      const team = await getTeam(teamId);
      if (team) {
        const { randomUUID } = await import("crypto");
        const msg = {
          id: randomUUID(),
          teamId,
          fromAgentId: "operator",
          toAgentId: team.coordinator.agentId,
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
        const msgs = await listMessages(teamId);
        msgs.push(msg);
        await saveMessages(teamId, msgs);
      }

      respond(true, { retried: true, taskId, newStatus: task.status });
    });

    // --- Operator inbox (cross-team unread messages to "operator") ---
    api.registerGatewayMethod("team.operatorInbox", async ({ params, respond }) => {
      const { limit } = params as { limit?: number };
      const teams = await listTeams();
      const allOperatorMessages: Array<{ id: string; teamId: string; fromAgentId: string; toAgentId?: string; subject?: string; body: string; sentAt: string; readBy: string[] }> = [];

      for (const team of teams) {
        const msgs = await listMessages(team.id);
        const operatorMsgs = msgs.filter(
          (m) => m.toAgentId === "operator" && !m.readBy.includes("operator"),
        );
        allOperatorMessages.push(...operatorMsgs);
      }

      allOperatorMessages.sort((a, b) => b.sentAt.localeCompare(a.sentAt));
      respond(true, allOperatorMessages.slice(0, limit ?? 50));
    });

    api.registerGatewayMethod("team.operatorMarkRead", async ({ params, respond }) => {
      const { messageIds } = params as { messageIds: string[] };
      const teams = await listTeams();

      let marked = 0;
      for (const team of teams) {
        const msgs = await listMessages(team.id);
        let changed = false;
        for (const msg of msgs) {
          if (messageIds.includes(msg.id) && !msg.readBy.includes("operator")) {
            msg.readBy.push("operator");
            changed = true;
            marked++;
          }
        }
        if (changed) {
          await saveMessages(team.id, msgs);
        }
      }

      respond(true, { marked });
    });
  },
};

export default teamOrchestration;

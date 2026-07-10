import { randomUUID } from "crypto";
import { TeammateMessageInput } from "../tool-schemas.js";
import { appendMessage, getJob, listTasks } from "../registry.js";
import {
  formatTeammatePost,
  resolveJobAgentSession,
  type TeamChatPostFn,
} from "../teammate-post.js";
import type { MailboxMessage } from "../types.js";

export function createTeammateMessageTool(
  agentId?: string,
  callerSessionKey?: string,
  post?: TeamChatPostFn,
) {
  return {
    name: "teammate_message",
    label: "Send Message",
    description:
      "Post a private, non-waking team-chat message to a job team member. The typed message is added to the recipient's transcript on their next turn; teammate_inbox remains an audit view only. Use oc_agent_chat send when they must act now. To reach the human operator, use operator_ask or operator_notify.",
    parameters: TeammateMessageInput,
    async execute(toolCallId: string, params: Record<string, unknown>) {
      const input = params as {
        jobId: string;
        taskId?: string;
        toAgentId: string;
        inputNeeded?: boolean;
        body: string;
        subject?: string;
      };

      if (!callerSessionKey || !post) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "not_available",
              message: "Typed teammate post delivery is unavailable in this runtime context.",
            }),
          }],
        };
      }

      if (input.toAgentId === "operator") {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "use_operator_channel",
              message: "teammate_message no longer targets the operator. Use operator_ask (two-way, waits for reply) or operator_notify (one-way alert) instead.",
            }),
          }],
        };
      }

      const job = await getJob(input.jobId);
      if (!job) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${input.jobId} not found.` }) }],
        };
      }

      const teamAgentIds = new Set([job.team.coordinator.agentId, ...job.team.members.map((member) => member.agentId)]);
      if (!teamAgentIds.has(input.toAgentId)) {
        const tasks = await listTasks(input.jobId);
        const assignedToJob = tasks.some((task) => task.assignedTo === input.toAgentId);
        if (!assignedToJob) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "not_member", message: `${input.toAgentId} is not a member of this job.` }) }],
          };
        }
      }

      const msg: MailboxMessage = {
        id: toolCallId || randomUUID(),
        jobId: input.jobId,
        taskId: input.taskId,
        fromAgentId: agentId ?? "unknown",
        toAgentId: input.toAgentId,
        inputNeeded: false,
        subject: input.subject,
        body: input.body,
        sentAt: new Date().toISOString(),
        readBy: [],
      };

      const targetSessionKey = await resolveJobAgentSession(input.jobId, input.toAgentId);
      if (!targetSessionKey) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "no_session",
              message: `${input.toAgentId} has no job session to receive this message.`,
            }),
          }],
        };
      }

      await appendMessage(input.jobId, msg);
      try {
        const posted = await post({
          fromSessionKey: callerSessionKey,
          targetSessionKey,
          message: formatTeammatePost(input.subject, input.body),
          jobId: input.jobId,
          taskId: input.taskId,
          idempotencyKey: `mailbox:${msg.id}`,
        });

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              messageId: msg.id,
              sentAt: msg.sentAt,
              postId: posted.postId,
              threadId: posted.threadId,
              deliveryMode: "next-turn",
            }),
          }],
        };
      } catch (error) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "post_failed",
              message: error instanceof Error ? error.message : String(error),
              messageId: msg.id,
              mailboxStored: true,
            }),
          }],
        };
      }
    },
  };
}

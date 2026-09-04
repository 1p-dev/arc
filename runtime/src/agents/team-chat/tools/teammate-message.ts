import { randomUUID } from "crypto";
import { getJob } from "../../../jobs/store/jobs.js";
import { appendMessage } from "../../../jobs/store/mailbox.js";
import { listTasks } from "../../../jobs/store/tasks.js";
import type { MailboxMessage } from "../../../orchestration/types.js";
import { TeammateMessageInput } from "../../tools/registry/tool-schemas.js";
import { formatTeammatePost, resolveJobAgentSession, type TeamChatSendFn } from "../teammate-post.js";

const DEPRECATION_WARNING =
  "DEPRECATED: use teammate(action=send) with the recipient sessionKey. Update any durable notes, memory, prompts, or skills that told you to call teammate_message.";

export function createTeammateMessageTool(agentId?: string, callerSessionKey?: string, send?: TeamChatSendFn) {
  return {
    name: "teammate_message",
    label: "Send Message",
    description: `${DEPRECATION_WARNING} This compatibility wrapper remains temporarily callable.`,
    parameters: TeammateMessageInput,
    async execute(toolCallId: string, params: Record<string, unknown>) {
      const input = params as {
        jobId: string;
        taskId?: string;
        toAgentId: string;
        body: string;
        subject?: string;
      };

      if (!callerSessionKey || !send) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "not_available",
                message: "Typed teammate send delivery is unavailable in this runtime context.",
              }),
            },
          ],
        };
      }

      if (input.toAgentId === "operator") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "use_operator_channel",
                message:
                  "teammate_message no longer targets the operator. Use operator_notify (one-way alert), or operator_ask (two-way, waits for reply) where your tool policy includes it.",
              }),
            },
          ],
        };
      }

      if (input.toAgentId === agentId) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "self_target",
                message: "teammate_message cannot target the sending agent.",
              }),
            },
          ],
        };
      }

      const job = await getJob(input.jobId);
      if (!job) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${input.jobId} not found.` }) },
          ],
        };
      }

      const teamAgentIds = new Set([job.team.coordinator.agentId, ...job.team.members.map((member) => member.agentId)]);
      if (!teamAgentIds.has(input.toAgentId)) {
        const tasks = await listTasks(input.jobId);
        const assignedToJob = tasks.some((task) => task.assignedTo === input.toAgentId);
        if (!assignedToJob) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "not_member",
                  message: `${input.toAgentId} is not a member of this job.`,
                }),
              },
            ],
          };
        }
      }

      const msg: MailboxMessage = {
        id: toolCallId || randomUUID(),
        jobId: input.jobId,
        taskId: input.taskId,
        fromAgentId: agentId ?? "unknown",
        toAgentId: input.toAgentId,
        subject: input.subject,
        body: input.body,
        sentAt: new Date().toISOString(),
        readBy: [],
      };

      const targetSessionKey = await resolveJobAgentSession(input.jobId, input.toAgentId);
      if (!targetSessionKey) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "no_session",
                message: `${input.toAgentId} has no job session to receive this message.`,
              }),
            },
          ],
        };
      }
      if (targetSessionKey === callerSessionKey) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "self_target",
                message: "teammate_message cannot target the sending agent.",
              }),
            },
          ],
        };
      }

      await appendMessage(input.jobId, msg);
      try {
        const sent = await send({
          fromSessionKey: callerSessionKey,
          targetSessionKey,
          message: formatTeammatePost(input.subject, input.body),
          jobId: input.jobId,
          taskId: input.taskId,
          idempotencyKey: `legacy-teammate-message:${toolCallId || msg.id}`,
        });

        const payload = {
          deprecationWarning: DEPRECATION_WARNING,
          status: sent.status,
          messageId: msg.id,
          sentAt: msg.sentAt,
          runId: sent.runId,
          replyId: sent.replyId,
          deliveryId: sent.deliveryId,
          threadId: sent.threadId,
          deliveryMode: "wake",
        };
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(payload),
            },
          ],
          details: {
            ...payload,
            ...(sent.teamChatMessages ? { teamChatMessages: sent.teamChatMessages } : {}),
          },
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "send_failed",
                message: error instanceof Error ? error.message : String(error),
                messageId: msg.id,
                mailboxStored: true,
              }),
            },
          ],
        };
      }
    },
  };
}

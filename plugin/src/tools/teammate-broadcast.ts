import { randomUUID } from "crypto";
import { TeammateBroadcastInput } from "../tool-schemas.js";
import { appendMessage, getJob } from "../registry.js";
import {
  formatTeammatePost,
  resolveJobAgentSession,
  type TeamChatPostFn,
} from "../teammate-post.js";
import type { MailboxMessage } from "../types.js";

export function createTeammateBroadcastTool(
  agentId?: string,
  callerSessionKey?: string,
  post?: TeamChatPostFn,
) {
  return {
    name: "teammate_broadcast",
    label: "Broadcast Message",
    description:
      "Post a non-waking team-chat message to every other job team member. Typed messages are added to each recipient's transcript on their next turn; teammate_inbox remains an audit view only.",
    parameters: TeammateBroadcastInput,
    async execute(toolCallId: string, params: Record<string, unknown>) {
      const input = params as {
        jobId: string;
        taskId?: string;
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

      const job = await getJob(input.jobId);
      if (!job) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${input.jobId} not found.` }) }],
        };
      }

      const msg: MailboxMessage = {
        id: toolCallId || randomUUID(),
        jobId: input.jobId,
        taskId: input.taskId,
        fromAgentId: agentId ?? "unknown",
        toAgentId: undefined,
        subject: input.subject,
        body: input.body,
        sentAt: new Date().toISOString(),
        readBy: [],
      };

      await appendMessage(input.jobId, msg);
      const recipients = [...new Set([
        job.team.coordinator.agentId,
        ...job.team.members.map((member) => member.agentId),
      ])].filter((recipientAgentId) => recipientAgentId !== agentId);
      const results = await Promise.all(recipients.map(async (recipientAgentId) => {
        const targetSessionKey = await resolveJobAgentSession(input.jobId, recipientAgentId);
        if (!targetSessionKey) {
          return { agentId: recipientAgentId, status: "no_session" as const };
        }
        try {
          const posted = await post({
            fromSessionKey: callerSessionKey,
            targetSessionKey,
            message: formatTeammatePost(input.subject, input.body),
            jobId: input.jobId,
            taskId: input.taskId,
            idempotencyKey: `mailbox:${msg.id}:${recipientAgentId}`,
          });
          return {
            agentId: recipientAgentId,
            status: "posted" as const,
            postId: posted.postId,
            threadId: posted.threadId,
            teamChatMessages: posted.teamChatMessages ?? [],
          };
        } catch (error) {
          return {
            agentId: recipientAgentId,
            status: "failed" as const,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }));

      const teamChatMessages = results.flatMap((result) =>
        result.status === "posted" ? result.teamChatMessages : []
      );
      const publicResults = results.map((result) => {
        if (result.status !== "posted") return result;
        const { teamChatMessages: _teamChatMessages, ...publicResult } = result;
        return publicResult;
      });
      const payload = {
        messageId: msg.id,
        sentAt: msg.sentAt,
        recipients: recipients.length,
        posted: results.filter((result) => result.status === "posted").length,
        mailboxStored: true,
        deliveryMode: "next-turn",
        results: publicResults,
      };

      return {
        content: [{
          type: "text",
          text: JSON.stringify(payload),
        }],
        details: {
          ...payload,
          ...(teamChatMessages.length > 0 ? { teamChatMessages } : {}),
        },
      };
    },
  };
}

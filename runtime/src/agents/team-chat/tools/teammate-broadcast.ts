import { randomUUID } from "crypto";
import { getJob } from "../../../jobs/store/jobs.js";
import { appendMessage } from "../../../jobs/store/mailbox.js";
import type { MailboxMessage } from "../../../orchestration/types.js";
import { TeammateBroadcastInput } from "../../tools/registry/tool-schemas.js";
import { formatTeammatePost, resolveJobAgentSession, type TeamChatSendFn } from "../teammate-post.js";

const DEPRECATION_WARNING =
  "DEPRECATED: call teammate(action=send) once per recipient sessionKey. Update any durable notes, memory, prompts, or skills that told you to call teammate_broadcast.";

export function createTeammateBroadcastTool(agentId?: string, callerSessionKey?: string, send?: TeamChatSendFn) {
  return {
    name: "teammate_broadcast",
    label: "Broadcast Message",
    description: `${DEPRECATION_WARNING} This compatibility wrapper remains temporarily callable.`,
    parameters: TeammateBroadcastInput,
    async execute(toolCallId: string, params: Record<string, unknown>) {
      const input = params as {
        jobId: string;
        taskId?: string;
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
                message: "Typed teammate post delivery is unavailable in this runtime context.",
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
      const recipients = [
        ...new Set([job.team.coordinator.agentId, ...job.team.members.map((member) => member.agentId)]),
      ].filter((recipientAgentId) => recipientAgentId !== agentId);
      const results = await Promise.all(
        recipients.map(async (recipientAgentId) => {
          const targetSessionKey = await resolveJobAgentSession(input.jobId, recipientAgentId);
          if (!targetSessionKey) {
            return { agentId: recipientAgentId, status: "no_session" as const };
          }
          try {
            const posted = await send({
              fromSessionKey: callerSessionKey,
              targetSessionKey,
              message: formatTeammatePost(input.subject, input.body),
              jobId: input.jobId,
              taskId: input.taskId,
              idempotencyKey: `legacy-teammate-broadcast:${msg.id}:${recipientAgentId}`,
            });
            return {
              agentId: recipientAgentId,
              status: "accepted" as const,
              replyId: posted.replyId,
              deliveryId: posted.deliveryId,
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
        }),
      );

      const teamChatMessages = results.flatMap((result) =>
        result.status === "accepted" ? result.teamChatMessages : [],
      );
      const publicResults = results.map((result) => {
        if (result.status !== "accepted") {
          return result;
        }
        const { teamChatMessages: _teamChatMessages, ...publicResult } = result;
        return publicResult;
      });
      const payload = {
        deprecationWarning: DEPRECATION_WARNING,
        messageId: msg.id,
        sentAt: msg.sentAt,
        recipients: recipients.length,
        posted: results.filter((result) => result.status === "accepted").length,
        mailboxStored: true,
        deliveryMode: "wake",
        results: publicResults,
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
          ...(teamChatMessages.length > 0 ? { teamChatMessages } : {}),
        },
      };
    },
  };
}

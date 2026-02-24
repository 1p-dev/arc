import { randomUUID } from "crypto";
import { TeammateBroadcastInput } from "../tool-schemas.js";
import { getJob, listMessages, saveMessages } from "../registry.js";
import type { MailboxMessage } from "../types.js";

export function createTeammateBroadcastTool(agentId?: string) {
  return {
    name: "teammate_broadcast",
    label: "Broadcast Message",
    description:
      "Broadcast an async message to all job team members. Everyone sees it in their teammate_inbox.",
    parameters: TeammateBroadcastInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        jobId: string;
        body: string;
        subject?: string;
      };

      const job = await getJob(input.jobId);
      if (!job) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${input.jobId} not found.` }) }],
        };
      }

      const msg: MailboxMessage = {
        id: randomUUID(),
        jobId: input.jobId,
        fromAgentId: agentId ?? "unknown",
        toAgentId: undefined,
        subject: input.subject,
        body: input.body,
        sentAt: new Date().toISOString(),
        readBy: [],
      };

      const messages = await listMessages(input.jobId);
      messages.push(msg);
      await saveMessages(input.jobId, messages);

      const recipientCount = job.team.members.length + 1;

      return {
        content: [{
          type: "text",
          text: JSON.stringify({ messageId: msg.id, sentAt: msg.sentAt, recipients: recipientCount }),
        }],
      };
    },
  };
}

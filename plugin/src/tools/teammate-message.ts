import { randomUUID } from "crypto";
import { TeammateMessageInput } from "../tool-schemas.js";
import { getTeam, listMessages, saveMessages } from "../registry.js";
import type { MailboxMessage } from "../types.js";

export function createTeammateMessageTool(agentId?: string) {
  return {
    name: "teammate_message",
    label: "Send Message",
    description:
      "Send a private async message to a team member. The recipient reads it via teammate_inbox.",
    parameters: TeammateMessageInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        teamId: string;
        toAgentId: string;
        body: string;
        subject?: string;
      };

      const team = await getTeam(input.teamId);
      if (!team) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Team ${input.teamId} not found.` }) }],
        };
      }

      const allAgentIds = [team.coordinator.agentId, ...team.members.map((m) => m.agentId)];
      if (input.toAgentId !== "operator" && !allAgentIds.includes(input.toAgentId)) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_member", message: `${input.toAgentId} is not a member of this team.` }) }],
        };
      }

      const msg: MailboxMessage = {
        id: randomUUID(),
        teamId: input.teamId,
        fromAgentId: agentId ?? "unknown",
        toAgentId: input.toAgentId,
        subject: input.subject,
        body: input.body,
        sentAt: new Date().toISOString(),
        readBy: [],
      };

      const messages = await listMessages(input.teamId);
      messages.push(msg);
      await saveMessages(input.teamId, messages);

      return {
        content: [{ type: "text", text: JSON.stringify({ messageId: msg.id, sentAt: msg.sentAt }) }],
      };
    },
  };
}

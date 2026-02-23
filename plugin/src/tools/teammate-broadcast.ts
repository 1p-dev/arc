import { randomUUID } from "crypto";
import { TeammateBroadcastInput } from "../tool-schemas.js";
import { getTeam, listMessages, saveMessages } from "../registry.js";
import type { MailboxMessage } from "../types.js";

export function createTeammateBroadcastTool(agentId?: string) {
  return {
    name: "teammate_broadcast",
    label: "Broadcast Message",
    description:
      "Broadcast an async message to all team members. Everyone sees it in their teammate_inbox.",
    parameters: TeammateBroadcastInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        teamId: string;
        body: string;
        subject?: string;
      };

      const team = await getTeam(input.teamId);
      if (!team) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Team ${input.teamId} not found.` }) }],
        };
      }

      const msg: MailboxMessage = {
        id: randomUUID(),
        teamId: input.teamId,
        fromAgentId: agentId ?? "unknown",
        toAgentId: undefined,
        subject: input.subject,
        body: input.body,
        sentAt: new Date().toISOString(),
        readBy: [],
      };

      const messages = await listMessages(input.teamId);
      messages.push(msg);
      await saveMessages(input.teamId, messages);

      const recipientCount = team.members.length + 1; // members + coordinator

      return {
        content: [{
          type: "text",
          text: JSON.stringify({ messageId: msg.id, sentAt: msg.sentAt, recipients: recipientCount }),
        }],
      };
    },
  };
}

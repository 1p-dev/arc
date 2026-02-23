import { TeammateInboxInput } from "../tool-schemas.js";
import { listMessages, saveMessages } from "../registry.js";

export function createTeammateInboxTool(agentId?: string) {
  return {
    name: "teammate_inbox",
    label: "Read Inbox",
    description:
      "Read unread messages addressed to you (private or broadcast). By default marks them as read.",
    parameters: TeammateInboxInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as { teamId: string; markRead?: boolean };
      const markRead = input.markRead !== false;
      const me = agentId ?? "unknown";

      const messages = await listMessages(input.teamId);

      const unread = messages.filter((msg) => {
        const isForMe = msg.toAgentId === me || msg.toAgentId === undefined;
        const notRead = !msg.readBy.includes(me);
        const notFromMe = msg.fromAgentId !== me;
        return isForMe && notRead && notFromMe;
      });

      if (markRead && unread.length > 0) {
        for (const msg of unread) {
          msg.readBy.push(me);
        }
        await saveMessages(input.teamId, messages);
      }

      // Sort oldest first
      unread.sort((a, b) => a.sentAt.localeCompare(b.sentAt));

      return {
        content: [{ type: "text", text: JSON.stringify(unread, null, 2) }],
      };
    },
  };
}

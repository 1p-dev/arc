import { listMessages, markMessagesRead } from "../../../jobs/store/mailbox.js";
import { TeammateInboxInput } from "../../tools/registry/tool-schemas.js";

export function createTeammateInboxTool(agentId?: string) {
  return {
    name: "teammate_inbox",
    label: "Read Inbox",
    description:
      "Legacy audit view of job messages. Typed teammate posts already arrive in your transcript; no polling is required. By default marks returned audit rows as read.",
    parameters: TeammateInboxInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as { jobId: string; markRead?: boolean };
      const markRead = input.markRead !== false;
      const me = agentId ?? "unknown";

      const messages = await listMessages(input.jobId);

      const unread = messages.filter((msg) => {
        const isForMe = msg.toAgentId === me || msg.toAgentId === undefined;
        const notRead = !msg.readBy.includes(me);
        const notFromMe = msg.fromAgentId !== me;
        return isForMe && notRead && notFromMe;
      });

      if (markRead && unread.length > 0) {
        await markMessagesRead(
          input.jobId,
          unread.map((message) => message.id),
          me,
        );
      }

      unread.sort((a, b) => a.sentAt.localeCompare(b.sentAt));

      return {
        content: [{ type: "text", text: JSON.stringify(unread, null, 2) }],
      };
    },
  };
}

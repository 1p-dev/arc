import { randomUUID } from "crypto";
import { TeammateMessageInput } from "../tool-schemas.js";
import { getJob, listMessages, listTasks, saveMessages } from "../registry.js";
import type { MailboxMessage } from "../types.js";

export function createTeammateMessageTool(agentId?: string) {
  return {
    name: "teammate_message",
    label: "Send Message",
    description:
      "Send a private async message to a job team member via the job mailbox. Job-scoped: requires the jobId of a job you belong to, and the recipient must be on that job's team. The recipient does NOT wake -- they read it via teammate_inbox on their next turn. No jobId (you are not a job worker), recipient outside the job, or you need them to act now: use oc_sessions_send to message their session directly instead. To reach the human operator, use operator_ask (two-way) or operator_notify (one-way) -- those route to every channel the operator has configured.",
    parameters: TeammateMessageInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        jobId: string;
        toAgentId: string;
        inputNeeded?: boolean;
        body: string;
        subject?: string;
      };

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
        // Fallback: check if the agent has been assigned any tasks in this job
        const tasks = await listTasks(input.jobId);
        const assignedToJob = tasks.some((t) => t.assignedTo === input.toAgentId);
        if (!assignedToJob) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "not_member", message: `${input.toAgentId} is not a member of this job.` }) }],
          };
        }
      }

      const msg: MailboxMessage = {
        id: randomUUID(),
        jobId: input.jobId,
        fromAgentId: agentId ?? "unknown",
        toAgentId: input.toAgentId,
        inputNeeded: false,
        subject: input.subject,
        body: input.body,
        sentAt: new Date().toISOString(),
        readBy: [],
      };

      const messages = await listMessages(input.jobId);
      messages.push(msg);
      await saveMessages(input.jobId, messages);

      return {
        content: [{ type: "text", text: JSON.stringify({ messageId: msg.id, sentAt: msg.sentAt }) }],
      };
    },
  };
}

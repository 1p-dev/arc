import { randomUUID } from "node:crypto";
import { z } from "zod";
import { defineMcpTool, type McpToolDefinition, type McpToolResult } from "../tool-definition.js";

/**
 * Lane 2 of private-repo/1p/plans/easy-mcp/PLAN.md: the harness talks and acts.
 *
 * Each tool is one call onto a gateway RPC, made as the harness; the RPCs do
 * the work and decide who is speaking from the caller, never from these
 * arguments. `chat_start` and `chat_send` land in the chat as the harness, not
 * the operator (`chat.send`'s harness branch), `decision_answer` is recorded as
 * answered by the harness, and `notify_operator` reaches the operator marked as
 * from it.
 */

type ChatSendPayload = { status?: string; sessionKey?: string; cursor?: number; notice?: string };

/** What a harness reads after sending: where the message went and where to read the reply from. */
function sentResult(chat: string, payload: ChatSendPayload, lead: string): McpToolResult {
  const status = payload.status ?? "queued";
  const cursor = typeof payload.cursor === "number" ? payload.cursor : 0;
  if (status === "handled") {
    // A `/model` message: answered by Player One itself, so no agent is answering.
    return {
      text: `${payload.notice ?? "Handled by Arc."} It is shown in the chat; no agent was sent this message.`,
      structured: { chat, status, cursor, ...(payload.notice ? { notice: payload.notice } : {}) },
    };
  }
  const how =
    status === "duplicate"
      ? "This id was already delivered, so nothing new was sent."
      : status === "started"
        ? "The agent is answering now."
        : "The agent answers when its current turn ends.";
  return {
    text: `${lead} ${how} Read the reply with chat_read(chat: "${chat}", after: ${cursor}).`,
    structured: { chat, status, cursor },
  };
}

const chatStart = defineMcpTool({
  name: "chat_start",
  description:
    "Start a new chat with an Arc agent and send it your first message. The chat appears in Arc under the " +
    "project you name, with your messages shown as yours, not the operator's. Returns the chat and a cursor; " +
    "read the reply with chat_read after that cursor.",
  scope: "mcp.chat",
  methods: ["sessions.create"],
  inputSchema: {
    agent: z.string().trim().min(1).describe("The agent's id, from agents_list."),
    message: z.string().trim().min(1).describe("Your first message to the agent."),
    project: z.string().trim().min(1).optional().describe("A project id to file the chat under."),
  },
  async run(ctx, args) {
    // `aa` is the chat shape the sidebar lists as an operator chat for every
    // agent, the passthrough agent included.
    const key = `agent:${args.agent}:aa:${randomUUID()}`;
    const created = await ctx.call<ChatSendPayload & { key?: string; runError?: { message?: string } }>(
      "sessions.create",
      {
        key,
        agentId: args.agent,
        message: args.message,
        ...(args.project ? { projectId: args.project } : {}),
      },
    );
    const chat = created.key ?? key;
    if (created.runError) {
      return {
        text: `Started chat ${chat}, but the message was not delivered: ${created.runError.message ?? "refused"}. Send it again with chat_send.`,
        structured: { chat, status: "not_delivered" },
      };
    }
    return sentResult(chat, created, `Started chat ${chat} with ${args.agent}.`);
  },
});

const chatSend = defineMcpTool({
  name: "chat_send",
  description:
    "Send a message into an existing Arc chat: one you started, one from chats_list, or one an agent opened " +
    "with you from your inbox. It is shown as from you, not the operator. Pass the same id to retry safely. " +
    "Returns a cursor; read the reply with chat_read after it. A message that is only `/model provider/model` (or " +
    "`/model` to read the current one) sets the model of a chat you started or were given, when your key was given " +
    "that; Arc answers it with one line in the chat and sends the agent nothing. Any other command is plain text.",
  scope: "mcp.chat",
  methods: ["chat.send"],
  inputSchema: {
    chat: z.string().trim().min(1).describe("The chat's key."),
    message: z.string().trim().min(1).describe("What to say."),
    id: z.string().trim().min(1).max(200).optional().describe("A retry key: the same id is delivered once."),
  },
  async run(ctx, args) {
    const payload = await ctx.call<ChatSendPayload>("chat.send", {
      sessionKey: args.chat,
      message: args.message,
      idempotencyKey: args.id ?? randomUUID(),
    });
    const chat = payload.sessionKey ?? args.chat;
    return sentResult(chat, payload, `Sent to ${chat}.`);
  },
});

const decisionAnswer = defineMcpTool({
  name: "decision_answer",
  description:
    "Answer a decision waiting for the operator, by its id from decisions_list. Arc records the answer as " +
    "given by you on the operator's behalf, and passes it to whoever asked.",
  scope: "mcp.decide",
  methods: ["operator.respondToRequest"],
  inputSchema: {
    id: z.string().trim().min(1).describe("The decision's id."),
    answer: z.string().trim().min(1).describe("The answer, in the words the question asks for."),
  },
  async run(ctx, args) {
    const result = await ctx.call<{ sourceHandled?: boolean }>("operator.respondToRequest", {
      requestId: args.id,
      answer: args.answer,
    });
    return {
      text: `Answered decision ${args.id}.`,
      structured: { id: args.id, answered: true, delivered: result.sourceHandled === true },
    };
  },
});

const notifyOperator = defineMcpTool({
  name: "notify_operator",
  description:
    "Tell the operator something on their notification channels (the Arc bell, and Telegram, Slack or email " +
    "if they set them up), marked as from you. One-way: nothing waits for a reply.",
  scope: "mcp.notify",
  methods: ["operator.notify"],
  inputSchema: {
    text: z.string().trim().min(1).max(4000).describe("The message."),
    urgency: z
      .enum(["urgent", "normal", "low", "critical", "quiet", "fyi"])
      .optional()
      .describe(
        "How important this is: urgent (requires a one-line reason), normal (default) or low. Legacy aliases critical, quiet and fyi are also accepted.",
      ),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("Required when urgency is urgent (or legacy critical): one-line reason shown to the operator."),
  },
  async run(ctx, args) {
    const result = await ctx.call<{
      notified?: boolean;
      inInbox?: boolean;
      channels?: string[];
      mode?: string;
      note?: string;
    }>("operator.notify", {
      message: args.text,
      urgency: args.urgency ?? "normal",
      ...(args.reason ? { reason: args.reason } : {}),
    });
    const channels = Array.isArray(result.channels) ? result.channels : [];
    const text =
      channels.length > 0
        ? `Notified the operator on ${channels.join(", ")}.`
        : typeof result.note === "string" && result.note.trim()
          ? result.note.trim()
          : result.inInbox === true
            ? "Recorded in the operator's Inbox. No alert channel was pinged."
            : "No channel took the notification.";
    return {
      text,
      structured: {
        notified: result.notified === true,
        ...(result.inInbox === true ? { inInbox: true } : {}),
        channels,
        ...(typeof result.mode === "string" && result.mode ? { mode: result.mode } : {}),
        ...(typeof result.note === "string" && result.note ? { note: result.note } : {}),
      },
    };
  },
});

/** Owned by lane 2 (chat, decisions, notify, owner switch) of private-repo/1p/plans/easy-mcp/PLAN.md. */
export const CHAT_TOOLS: readonly McpToolDefinition[] = [chatStart, chatSend, decisionAnswer, notifyOperator];

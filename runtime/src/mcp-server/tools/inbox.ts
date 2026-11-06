import { z } from "zod";
import { truncateForModel } from "../../infra/truncate-for-model.js";
import { MCP_BUDGET } from "../budget.js";
import { defineMcpTool, type McpToolDefinition } from "../tool-definition.js";

/**
 * Lane 4 of private-repo/1p/plans/easy-mcp/PLAN.md, "Easy to the harness": the inbox.
 *
 * Player One's agents leave work for a harness by messaging it (the `message` tool,
 * channel `mcp`, target the harness's key id), and answer in the chats it
 * started. `inbox` reads what they said since the cursor, through `inbox.read`,
 * which takes the harness from its key, never from an argument. It returns at
 * once: how often to look is the harness's own decision. The answer goes back
 * with `chat_send` into the same chat.
 */

type InboxReadPayload = {
  rows?: Array<{ chat: string; agent: string; speaker: string; text: string; seq: number; ts: number }>;
  cursor?: string;
  more?: boolean;
  truncated?: string[];
};

const inbox = defineMcpTool({
  name: "inbox",
  description:
    "Read what Player One's agents have said to you: messages they sent you, and replies in chats you started. " +
    "Without `after`, what is waiting (what others said since you last spoke in each chat); with `after` " +
    "(the cursor a previous inbox returned), only what is new. Each row names its chat and agent; answer with " +
    "chat_send into that chat. Returns at once; call it again when you want to check.",
  scope: "mcp.read",
  methods: ["inbox.read"],
  inputSchema: {
    after: z.string().trim().min(1).optional().describe("The cursor a previous inbox returned."),
  },
  async run(ctx, args) {
    const payload = await ctx.call<InboxReadPayload>("inbox.read", {
      ...(args.after ? { after: args.after } : {}),
      limit: MCP_BUDGET.inboxRows,
      maxBytes: MCP_BUDGET.inboxMaxBytes,
    });
    const messages = (payload.rows ?? []).map((row) => ({
      chat: row.chat,
      agent: row.agent,
      speaker: row.speaker,
      text: truncateForModel(row.text, MCP_BUDGET.textChars, { what: "message" }),
      seq: row.seq,
      ts: row.ts,
    }));
    const cursor = payload.cursor ?? args.after ?? "";
    const more = payload.more === true;
    const truncated = payload.truncated ?? [];
    const lines = [
      messages.length === 0
        ? "Nothing new for you."
        : `${messages.length} message${messages.length === 1 ? "" : "s"} for you, oldest first:`,
    ];
    for (const message of messages) {
      lines.push(
        "",
        `[${message.speaker} | agent ${message.agent} | seq=${message.seq} ts=${message.ts}]`,
        `chat: ${message.chat}`,
        message.text,
      );
    }
    for (const chat of truncated) {
      lines.push("", `Chat ${chat} has more new messages than fit here: read it with chat_read.`);
    }
    lines.push(
      "",
      more
        ? `More is waiting: inbox with after "${cursor}" now.`
        : `Next time, inbox with after "${cursor}" for what is new. Answer with chat_send into the message's chat.`,
    );
    return {
      text: lines.join("\n"),
      structured: { messages, cursor, more, ...(truncated.length > 0 ? { truncated } : {}) },
    };
  },
});

/** Owned by lane 4 (Easy to the harness) of private-repo/1p/plans/easy-mcp/PLAN.md: inbox. */
export const INBOX_TOOLS: readonly McpToolDefinition[] = [inbox];

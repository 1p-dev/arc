import { z } from "zod";
import {
  formatHistoryMessageHeader,
  historyMessageSpeaker,
  historyMessageText,
  isChatHistoryMessage,
  NON_TEXT_HISTORY_MESSAGE,
  readHistoryMarker,
  sanitizeHistoryMessage,
} from "../../agents/tools/sessions-history-format.js";
import {
  containsEmbeddedUntrustedContent,
  fenceExternalSenderText,
  fencePublicChatListField,
  fencePublicChatText,
  isPublicChatOwnerPrivateMessage,
  publicChatMessageLabel,
} from "../../agents/tools/sessions-public-chat.js";
import { gateChatRead } from "../../agents/tools/transcript-read-gate.js";
import { truncateForModel } from "../../infra/truncate-for-model.js";
import { filterTranscriptMessagesForNonOwner } from "../../sessions/owner-failure-redaction.js";
import {
  createPublicChatAccess,
  PUBLIC_CHATS_PARAM_DESCRIPTION,
  UNTRUSTED_CHAT_NOTICE,
} from "../../sessions/public-chat.js";
import { MCP_BUDGET } from "../budget.js";
import { defineMcpTool, McpToolError, type McpToolDefinition } from "../tool-definition.js";

/**
 * The read tools (private-repo/1p/plans/easy-mcp/PLAN.md, "Tools"): who is here, what
 * they are saying, and what is waiting for the operator. Each is one or two
 * RPC calls and a rendering; the RPCs own every rule about what is visible.
 *
 * Owned by lane 1. Lanes 2 to 4 add their tools in their own files.
 */

/** Any one text a harness reads, cut at the budget and said to be cut. */
function clip(text: string, what: string): string {
  return truncateForModel(text, MCP_BUDGET.textChars, { what });
}

// ---------------------------------------------------------------------------
// agents_list: `agents.list` joined with `agents.profiles`
// ---------------------------------------------------------------------------

type AgentsListPayload = {
  defaultId?: string;
  agents?: Array<{ id: string; name?: string; identity?: { name?: string } }>;
};

type AgentsProfilesPayload = {
  profiles?: Array<{
    agentId: string;
    name?: string;
    role?: string;
    domain?: string;
    strengths?: string;
    description?: string;
  }>;
};

const agentsList = defineMcpTool({
  name: "agents_list",
  description:
    "List the agents on this Arc instance: each agent's id (use it as `agent` elsewhere), its name, its role and what it is for. The default agent is marked.",
  scope: "mcp.read",
  methods: ["agents.list", "agents.profiles"],
  inputSchema: {},
  async run(ctx) {
    const [list, roster] = await Promise.all([
      ctx.call<AgentsListPayload>("agents.list", {}),
      ctx.call<AgentsProfilesPayload>("agents.profiles", {}),
    ]);
    const profiles = new Map((roster.profiles ?? []).map((profile) => [profile.agentId, profile]));
    const agents = (list.agents ?? []).map((agent) => {
      const profile = profiles.get(agent.id);
      const about = profile?.description?.trim() || profile?.strengths?.trim() || "";
      return {
        id: agent.id,
        name: agent.name?.trim() || agent.id,
        ...(profile?.role?.trim() ? { role: profile.role.trim() } : {}),
        ...(about ? { about: clip(about, "description") } : {}),
        default: agent.id === list.defaultId,
      };
    });
    const lines = [`${agents.length} agent${agents.length === 1 ? "" : "s"}:`];
    for (const agent of agents) {
      lines.push(
        `- ${agent.id}: ${agent.name}${agent.default ? " (default)" : ""}${agent.role ? `, ${agent.role}` : ""}`,
      );
      if (agent.about) {
        lines.push(`  ${agent.about}`);
      }
    }
    return { text: lines.join("\n"), structured: { agents } };
  },
});

// ---------------------------------------------------------------------------
// chats_list: `session_index.list`, the chat catalog the sidebar reads
// ---------------------------------------------------------------------------

type SessionIndexListPayload = {
  sessions?: Array<{
    sessionKey: string;
    agentId?: string;
    projectId?: string;
    title?: string | null;
    isPinned?: boolean;
    unreadAgentCount?: number;
    lastText?: string | null;
    lastTextAt?: string | null;
    updatedAt?: string;
  }>;
};

/**
 * `session_index.list` rather than `sidebar.chats.list`: the sidebar's own
 * list leaves out pinned chats and chats filed in folders (it fetches those
 * separately), and a harness asking what is going on needs all of them.
 */
const chatsList = defineMcpTool({
  name: "chats_list",
  description:
    "List chats, most recent first, across every project unless `project` is given, optionally for one `agent`. Each row gives the chat id to pass to chat_read, its title, its agent, its project and its last message. Pass the returned cursor to see older chats.",
  scope: "mcp.read",
  methods: ["session_index.list"],
  inputSchema: {
    project: z.string().min(1).optional().describe("A project id, from a chats_list row. Omit for every project."),
    agent: z.string().min(1).optional().describe("An agent id, from agents_list. Omit for every agent."),
    cursor: z.string().optional().describe("The cursor a previous chats_list returned, for the next, older page."),
    publicChats: z.boolean().optional().describe(PUBLIC_CHATS_PARAM_DESCRIPTION),
  },
  async run(ctx, args) {
    const offset = args.cursor === undefined ? 0 : Number(args.cursor);
    if (!Number.isSafeInteger(offset) || offset < 0 || (args.cursor !== undefined && !/^\d+$/.test(args.cursor))) {
      throw new McpToolError("invalid_argument", "cursor must be one a previous chats_list returned.");
    }
    const limit = MCP_BUDGET.chatsListRows;
    const payload = await ctx.call<SessionIndexListPayload>("session_index.list", {
      ...(args.project ? { projectId: args.project } : {}),
      ...(args.agent ? { agentId: args.agent } : {}),
      kinds: ["chat"],
      isArchived: false,
      minMessages: 1,
      orderBy: "lastTextAt",
      order: "desc",
      slim: true,
      includeTotal: false,
      // One more than a page says whether there is another.
      limit: limit + 1,
      offset,
    });
    const sessions = payload.sessions ?? [];
    const rawPage = sessions.slice(0, limit);
    const nextCursor = sessions.length > limit ? String(offset + limit) : undefined;
    // A harness is no agent here: a public sandboxed agent's chats are left
    // out unless it opts in, and then their title and last message are fenced
    // (audit item A3).
    const accessOf = createPublicChatAccess({
      requesterAgentId: null,
      optIn: args.publicChats === true,
    });
    const page = rawPage.filter((row) => accessOf(row.sessionKey) !== "hidden");
    const publicChatsHidden = rawPage.length - page.length;
    const visitorText = (row: (typeof page)[number], value: string, field: string) =>
      accessOf(row.sessionKey) === "fenced" ? fencePublicChatListField(value, field, row.sessionKey) : value;
    const chats = page.map((row) => ({
      chat: row.sessionKey,
      ...(accessOf(row.sessionKey) === "fenced" ? { publicChat: true } : {}),
      title: visitorText(row, row.title?.trim() || "Untitled", "title"),
      ...(row.agentId ? { agent: row.agentId } : {}),
      ...(row.projectId ? { project: row.projectId } : {}),
      ...(row.lastTextAt ? { lastMessageAt: row.lastTextAt } : {}),
      ...(row.lastText?.trim()
        ? { lastMessage: visitorText(row, clip(row.lastText.trim(), "message"), "last message") }
        : {}),
      pinned: row.isPinned === true,
      unread: (row.unreadAgentCount ?? 0) > 0,
    }));
    const lines = [
      chats.length === 0 ? "No chats." : `${chats.length} chat${chats.length === 1 ? "" : "s"}, most recent first:`,
    ];
    for (const chat of chats) {
      const facts = [
        chat.agent ? `agent ${chat.agent}` : undefined,
        chat.project ? `project ${chat.project}` : undefined,
        chat.lastMessageAt ? `last message ${chat.lastMessageAt}` : undefined,
        chat.pinned ? "pinned" : undefined,
        chat.unread ? "unread" : undefined,
      ].filter(Boolean);
      lines.push(`- ${chat.title} (${facts.join(", ")})`, `  chat: ${chat.chat}`);
      if (chat.lastMessage) {
        lines.push(`  ${chat.lastMessage}`);
      }
    }
    if (chats.some((chat) => chat.publicChat)) {
      lines.push(UNTRUSTED_CHAT_NOTICE);
    }
    if (publicChatsHidden > 0) {
      lines.push(
        `${publicChatsHidden} public sandboxed agent chat${publicChatsHidden === 1 ? "" : "s"} left out: pass publicChats: true to list them, fenced.`,
      );
    }
    if (nextCursor) {
      lines.push(`Older chats: chats_list with cursor "${nextCursor}".`);
    }
    return {
      text: lines.join("\n"),
      structured: {
        chats,
        ...(publicChatsHidden > 0 ? { publicChatsHidden } : {}),
        ...(nextCursor ? { cursor: nextCursor } : {}),
      },
    };
  },
});

// ---------------------------------------------------------------------------
// chat_read: `chat.history.page`, in the compact form the model reads
// ---------------------------------------------------------------------------

type ChatHistoryPagePayload = {
  sessionKey: string;
  messages?: unknown[];
  latestSeq?: number;
  throughSeq?: number;
  resetRequired?: boolean;
  resetReason?: string;
};

/**
 * The cursor is the transcript's sequence number: `after` is passed straight
 * to `chat.history.page`, and the next cursor is the page's `throughSeq`, the
 * last row it read. That equals `latestSeq` whenever the page reached the end,
 * which is also the cursor `chat_send` hands back, so a harness that sends and
 * then reads from that cursor sees the reply. It differs only when the page
 * was cut by its row or byte limit, where `latestSeq` would skip the rows in
 * between.
 */
const chatRead = defineMcpTool({
  name: "chat_read",
  description:
    "Read a chat as a compact transcript: who said what, oldest first. Without `after` it returns the latest messages; with `after` (the cursor a previous chat_read or chat_send returned) only what came since. A run that was refused or failed shows as a System row saying why nothing answered. Returns the cursor to pass next time.",
  scope: "mcp.read",
  methods: ["chat.history.page"],
  inputSchema: {
    chat: z.string().min(1).describe("The chat id, from chats_list or chat_start."),
    after: z.number().int().min(0).optional().describe("The cursor a previous chat_read or chat_send returned."),
    publicChats: z.boolean().optional().describe(PUBLIC_CHATS_PARAM_DESCRIPTION),
  },
  async run(ctx, args) {
    // A public sandboxed agent's chat: refused before it is read unless the
    // harness opts in, and then every message fenced (audit item A3).
    const gate = gateChatRead({
      requesterAgentId: null,
      sessionKey: args.chat,
      optIn: args.publicChats === true,
    });
    if (gate.kind === "refused") {
      throw new McpToolError("invalid_argument", gate.error);
    }
    const publicChatKey = gate.kind === "fenced" ? gate.sessionKey : undefined;
    const page = await ctx.call<ChatHistoryPagePayload>("chat.history.page", {
      sessionKey: args.chat,
      limit: MCP_BUDGET.chatReadRows,
      maxBytes: MCP_BUDGET.chatReadMaxBytes,
      ...(args.after === undefined ? {} : { after: args.after }),
    });
    if (page.resetRequired) {
      throw new McpToolError(
        "invalid_argument",
        `The chat changed since that cursor (${page.resetReason ?? "reset"}). Read it again without \`after\`.`,
      );
    }
    const cursor = page.throughSeq ?? page.latestSeq ?? args.after ?? 0;
    const visibleMessages = ctx.caller.scopes.includes("mcp.owner")
      ? (page.messages ?? [])
      : filterTranscriptMessagesForNonOwner(page.messages ?? []);
    const rows = visibleMessages
      .filter((message) =>
        isChatHistoryMessage(message, {
          includeSystem: false,
          includeTools: false,
          includeRunRefusals: true,
        }),
      )
      .map((message) =>
        sanitizeHistoryMessage(message, { includeReasoning: false, includeTurnInfo: false, hideKeys: true }),
      )
      .filter((entry) => !entry.drop && historyMessageText(entry.message, false) !== NON_TEXT_HISTORY_MESSAGE)
      .map((entry) => entry.message);
    const structuredRows = rows.map((message) => {
      const marker = readHistoryMarker(message);
      const text = clip(historyMessageText(message, false), "message");
      // A stranger in an ordinary chat (a channel, an A2A link, a hook) is
      // named by the chat's key and fenced too (review of A3, S2).
      const ordinary = historyMessageSpeaker(message, args.chat);
      const speaker = publicChatKey ? publicChatMessageLabel(message, publicChatKey) : ordinary.label;
      const ownerPrivateInPublicChat = Boolean(
        publicChatKey && isPublicChatOwnerPrivateMessage(message) && !containsEmbeddedUntrustedContent(text),
      );
      const fenced = Boolean((publicChatKey && !ownerPrivateInPublicChat) || (!publicChatKey && ordinary.untrusted));
      return {
        ...(marker ? { seq: marker.seq } : {}),
        speaker,
        // Cut first, fenced after, so no cut drops the fence's end.
        text: publicChatKey
          ? ownerPrivateInPublicChat
            ? text
            : fencePublicChatText(text, speaker, publicChatKey)
          : ordinary.untrusted
            ? fenceExternalSenderText(text, speaker, args.chat)
            : text,
        ...(fenced ? { fenced: true } : {}),
        ...(marker?.ts === undefined ? {} : { ts: marker.ts }),
      };
    });
    // The page stopped short of the newest row (its row or byte limit): more follows.
    const more = cursor < (page.latestSeq ?? cursor);
    const lines = [
      `Chat ${args.chat}: ${rows.length === 0 ? "no new messages" : `${rows.length} message${rows.length === 1 ? "" : "s"}`}.`,
      ...(structuredRows.some((row) => row.fenced) ? [UNTRUSTED_CHAT_NOTICE] : []),
      "",
      ...rows.map(
        (message, index) =>
          `${formatHistoryMessageHeader(message, structuredRows[index].speaker)}\n${structuredRows[index].text}\n`,
      ),
      more
        ? `More follows: chat_read with after ${cursor}.`
        : `Up to date. Next time, chat_read with after ${cursor} for what is new.`,
    ];
    return {
      text: lines.join("\n"),
      structured: { chat: args.chat, cursor, more, messages: structuredRows },
    };
  },
});

// ---------------------------------------------------------------------------
// decisions_list: `operator.listRequests`, the operator's pending decisions
// ---------------------------------------------------------------------------

type OperatorRequestRow = {
  id: string;
  question: string;
  context?: string;
  source?: {
    kind?: string;
    agentId?: string;
    jobId?: string;
    cronId?: string;
    webhookId?: string;
    stepName?: string;
  };
  urgency?: string;
  createdAt: string;
  deadline?: string;
  projectId?: string;
  /** False for a notice or a bell, which nothing waits on (absent on rows stored before the column). */
  expectReply?: boolean;
};

/** The request list's cursor (`createdAt` and `id`) as one opaque string. */
function encodeDecisionCursor(request: Pick<OperatorRequestRow, "createdAt" | "id">): string {
  return Buffer.from(JSON.stringify([request.createdAt, request.id]), "utf8").toString("base64url");
}

function decodeDecisionCursor(cursor: string): { createdAt: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (
      Array.isArray(parsed) &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      parsed[0] &&
      parsed[1]
    ) {
      return { createdAt: parsed[0], id: parsed[1] };
    }
  } catch {
    // Refused below.
  }
  throw new McpToolError("invalid_argument", "after must be a cursor a previous decisions_list returned.");
}

function describeSource(source: OperatorRequestRow["source"]): string | undefined {
  switch (source?.kind) {
    case "agent":
      return source.agentId ? `agent ${source.agentId}` : "an agent";
    case "flow":
      return source.stepName ? `flow step ${source.stepName}` : "a flow";
    case "job":
      return source.jobId ? `job ${source.jobId}` : "a job";
    case "cron":
      return source.cronId ? `schedule ${source.cronId}` : "a schedule";
    case "webhook":
      return source.webhookId ? `webhook ${source.webhookId}` : "a webhook";
    default:
      return undefined;
  }
}

/**
 * Without `after`, the pending decisions newest first, and the cursor is the
 * newest; with it, only decisions made since, oldest first, so a harness that
 * polls sees each new one once (`operator.listRequests` reads both ways).
 */
const decisionsList = defineMcpTool({
  name: "decisions_list",
  description:
    "List the decisions waiting for the operator: each one's id, the question, its context, who asked and how urgent it is. Without `after`, the newest pending ones; with `after` (the cursor a previous decisions_list returned) only those made since.",
  scope: "mcp.read",
  methods: ["operator.listRequests"],
  inputSchema: {
    after: z.string().min(1).optional().describe("The cursor a previous decisions_list returned."),
  },
  async run(ctx, args) {
    const after = args.after === undefined ? undefined : decodeDecisionCursor(args.after);
    const payload = await ctx.call<{ requests?: OperatorRequestRow[] }>("operator.listRequests", {
      status: "pending",
      limit: MCP_BUDGET.decisionsListRows,
      ...(after ? { after } : {}),
    });
    const requests = payload.requests ?? [];
    // A bell that expects no reply (a share join, a wake, a notice) is not a
    // decision: answering one is refused not_a_question, so it is never listed.
    // The cursor still moves past it, below, so a page of bells never sticks.
    const decisions = requests
      .filter((request) => request.expectReply !== false)
      .map((request) => ({
        id: request.id,
        question: clip(request.question, "question"),
        ...(request.context?.trim() ? { context: clip(request.context.trim(), "context") } : {}),
        ...(describeSource(request.source) ? { from: describeSource(request.source) } : {}),
        ...(request.urgency ? { urgency: request.urgency } : {}),
        createdAt: request.createdAt,
        ...(request.deadline ? { deadline: request.deadline } : {}),
        ...(request.projectId ? { project: request.projectId } : {}),
      }));
    // Newest first without a cursor, oldest first with one: either way the
    // next cursor is the newest decision seen, or the one passed in.
    const newest = after ? requests.at(-1) : requests[0];
    const cursor = newest ? encodeDecisionCursor(newest) : args.after;
    const lines = [
      decisions.length === 0
        ? after
          ? "No new decisions."
          : "Nothing is waiting for the operator."
        : `${decisions.length} decision${decisions.length === 1 ? "" : "s"} waiting for the operator:`,
    ];
    for (const decision of decisions) {
      const facts = [
        decision.from,
        decision.urgency,
        `asked ${decision.createdAt}`,
        decision.deadline ? `due ${decision.deadline}` : undefined,
      ].filter(Boolean);
      lines.push(`- ${decision.id} (${facts.join(", ")})`, `  ${decision.question}`);
      if (decision.context) {
        lines.push(`  Context: ${decision.context}`);
      }
    }
    if (cursor) {
      lines.push(`Next time, decisions_list with after "${cursor}" for new ones.`);
    }
    return { text: lines.join("\n"), structured: { decisions, ...(cursor ? { cursor } : {}) } };
  },
});

/** Owned by lane 1 (keys, endpoint, read tools) of private-repo/1p/plans/easy-mcp/PLAN.md: agents_list, chats_list, chat_read, decisions_list. */
export const READ_TOOLS: readonly McpToolDefinition[] = [agentsList, chatsList, chatRead, decisionsList];

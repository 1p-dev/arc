import { describe, expect, it, vi } from "vitest";
import type { ApiKeyCaller } from "../../gateway/api-key-caller.js";
import { sanitizeChatHistoryMessages } from "../../gateway/chat-history-policy.js";
import { appendAttachmentManifestToText } from "../../sessions/chat-attachment-manifest-codec.js";
import { MCP_BUDGET } from "../budget.js";
import { McpToolError, type McpToolContext, type McpToolDefinition } from "../tool-definition.js";
import { READ_TOOLS } from "./read.js";

/**
 * The four read tools against a fake `ctx.call`: what each asks the gateway
 * for (the RPC owns every visibility rule, so the ask IS the contract), and
 * what the harness reads back.
 */

const CALLER: ApiKeyCaller = {
  keyId: "ak_test",
  contactId: "contact_test",
  displayName: "Claude Code",
  scopes: ["mcp.read"],
  allowedMethods: new Set(),
};

function tool(name: string): McpToolDefinition {
  const found = READ_TOOLS.find((entry) => entry.name === name);
  if (!found) {
    throw new Error(`no tool ${name}`);
  }
  return found;
}

function fakeContext(answers: Record<string, unknown>) {
  const call = vi.fn(async (method: string, _params: Record<string, unknown>) => {
    if (!(method in answers)) {
      throw new Error(`unexpected call ${method}`);
    }
    return answers[method];
  });
  const ctx = { caller: CALLER, call } as unknown as McpToolContext;
  return { ctx, call };
}

describe("the read tools", () => {
  it("are the four lane-1 tools, all mcp.read, each calling only its own RPCs", () => {
    expect(READ_TOOLS.map((entry) => [entry.name, entry.scope, [...entry.methods]])).toEqual([
      ["agents_list", "mcp.read", ["agents.list", "agents.profiles"]],
      ["chats_list", "mcp.read", ["session_index.list"]],
      ["chat_read", "mcp.read", ["chat.history.page"]],
      ["decisions_list", "mcp.read", ["operator.listRequests"]],
    ]);
  });
});

describe("agents_list", () => {
  it("joins the roster with the profiles, marks the default, and clips a long description", async () => {
    const { ctx, call } = fakeContext({
      "agents.list": {
        defaultId: "main",
        agents: [
          { id: "main", name: "Player One" },
          // The runtime's row: its card's name, always present.
          { id: "research", name: "Researcher" },
          { id: "bare" },
        ],
      },
      "agents.profiles": {
        profiles: [
          { agentId: "main", role: "Chief of staff", strengths: "Runs the day" },
          { agentId: "research", role: "Research", description: "x".repeat(MCP_BUDGET.textChars * 3) },
        ],
      },
    });
    const result = await tool("agents_list").run(ctx, {});

    expect(call.mock.calls.map(([method]) => method).toSorted()).toEqual(["agents.list", "agents.profiles"]);
    const agents = (result.structured as { agents: Array<Record<string, unknown>> }).agents;
    expect(agents[0]).toEqual({
      id: "main",
      name: "Player One",
      role: "Chief of staff",
      about: "Runs the day",
      default: true,
    });
    expect(agents[1]).toMatchObject({ id: "research", name: "Researcher", role: "Research", default: false });
    expect(String(agents[1].about)).toContain("is truncated at");
    expect(agents[2]).toEqual({ id: "bare", name: "bare", default: false });
    expect(result.text).toContain("- main: Player One (default), Chief of staff");
  });
});

describe("chats_list", () => {
  const row = (index: number) => ({
    sessionKey: `agent:main:aa:${index}`,
    agentId: "main",
    projectId: "proj",
    title: `Chat ${index}`,
    isPinned: index === 0,
    unreadAgentCount: index === 1 ? 2 : 0,
    lastText: `last ${index}`,
    lastTextAt: `2026-09-23T10:0${index}:00.000Z`,
  });

  it("asks the chat catalog for recent chats of every kind a person talks in, pinned and foldered included", async () => {
    const { ctx, call } = fakeContext({ "session_index.list": { sessions: [row(0), row(1)] } });
    const result = await tool("chats_list").run(ctx, {});

    expect(call).toHaveBeenCalledWith("session_index.list", {
      kinds: ["chat"],
      isArchived: false,
      minMessages: 1,
      orderBy: "lastTextAt",
      order: "desc",
      slim: true,
      includeTotal: false,
      limit: MCP_BUDGET.chatsListRows + 1,
      offset: 0,
    });
    // No isPinned filter, no folder: pinned and foldered chats are listed.
    expect(call.mock.calls[0][1]).not.toHaveProperty("isPinned");
    const structured = result.structured as { chats: Array<Record<string, unknown>>; cursor?: string };
    expect(structured.cursor).toBeUndefined();
    expect(structured.chats[0]).toEqual({
      chat: "agent:main:aa:0",
      title: "Chat 0",
      agent: "main",
      project: "proj",
      lastMessageAt: "2026-09-23T10:00:00.000Z",
      lastMessage: "last 0",
      pinned: true,
      unread: false,
    });
    expect(structured.chats[1]).toMatchObject({ unread: true, pinned: false });
  });

  it("narrows by project and agent, and pages with the cursor it hands out", async () => {
    const full = Array.from({ length: MCP_BUDGET.chatsListRows + 1 }, (_, index) => row(index % 10));
    const { ctx, call } = fakeContext({ "session_index.list": { sessions: full } });
    const first = await tool("chats_list").run(ctx, { project: "proj", agent: "main" });
    const cursor = (first.structured as { cursor?: string }).cursor;
    expect(cursor).toBe(String(MCP_BUDGET.chatsListRows));
    expect((first.structured as { chats: unknown[] }).chats).toHaveLength(MCP_BUDGET.chatsListRows);
    expect(call.mock.calls[0][1]).toMatchObject({ projectId: "proj", agentId: "main", offset: 0 });

    await tool("chats_list").run(ctx, { cursor });
    expect(call.mock.calls[1][1]).toMatchObject({ offset: MCP_BUDGET.chatsListRows });
  });

  it("refuses a cursor it did not hand out", async () => {
    const { ctx, call } = fakeContext({ "session_index.list": { sessions: [] } });
    for (const cursor of ["-1", "abc", "1.5", ""]) {
      await expect(tool("chats_list").run(ctx, { cursor })).rejects.toMatchObject({ code: "invalid_argument" });
    }
    expect(call).not.toHaveBeenCalled();
  });
});

describe("chat_read", () => {
  const message = (seq: number, role: string, content: unknown, extra: Record<string, unknown> = {}) => ({
    role,
    content,
    ...extra,
    __playerOne: { id: `e${seq}`, seq, ts: 1_000 + seq },
  });

  it("reads the latest page without a cursor, in the compact form, and hands back throughSeq", async () => {
    const { ctx, call } = fakeContext({
      "chat.history.page": {
        sessionKey: "agent:main:aa:1",
        messages: [
          message(1, "user", "What did we decide about pricing?"),
          message(2, "assistant", [{ type: "toolCall", name: "memory_search" }]),
          message(3, "toolResult", "tool output"),
          message(4, "user", "[system] compaction", { provenance: { kind: "internal_system" } }),
          message(5, "assistant", [
            { type: "thinking", thinking: "private reasoning" },
            { type: "text", text: "We chose per-seat pricing." },
          ]),
        ],
        latestSeq: 5,
        throughSeq: 5,
      },
    });
    const result = await tool("chat_read").run(ctx, { chat: "agent:main:aa:1" });

    expect(call).toHaveBeenCalledWith("chat.history.page", {
      sessionKey: "agent:main:aa:1",
      limit: MCP_BUDGET.chatReadRows,
      maxBytes: MCP_BUDGET.chatReadMaxBytes,
    });
    const structured = result.structured as { cursor: number; more: boolean; messages: Array<Record<string, unknown>> };
    expect(structured.cursor).toBe(5);
    expect(structured.more).toBe(false);
    // Tool calls, tool results, system entries and reasoning are not the conversation.
    expect(structured.messages).toEqual([
      { seq: 1, speaker: "User", text: "What did we decide about pricing?", ts: 1_001 },
      { seq: 5, speaker: "Agent", text: "We chose per-seat pricing.", ts: 1_005 },
    ]);
    expect(result.text).toContain("[User | seq=1 entryId=e1 ts=1001]\nWhat did we decide about pricing?");
    expect(result.text).not.toContain("private reasoning");
    expect(result.text).toContain("chat_read with after 5");
  });

  it("shows a run that was refused at once as a System row saying why, so it is not read as still thinking", async () => {
    const limitText =
      "[system] ⚠️ ChatGPT usage limit reached. Wait for ChatGPT to reset at 10:00 UTC, or switch to another connected provider.";
    const { ctx } = fakeContext({
      "chat.history.page": {
        sessionKey: "agent:main:aa:1",
        messages: [
          message(1, "user", "Reload the extension."),
          message(2, "user", limitText, {
            provenance: { kind: "internal_system" },
            playerOneSystem: { type: "rate-limit", severity: "warn" },
          }),
          message(3, "user", "[system] mode on", {
            provenance: { kind: "internal_system" },
            playerOneSystem: { type: "mode-change", severity: "info" },
          }),
        ],
        latestSeq: 3,
        throughSeq: 3,
      },
    });
    const result = await tool("chat_read").run(ctx, { chat: "agent:main:aa:1" });

    const rows = (result.structured as { messages: Array<{ speaker: string; text: string }> }).messages;
    expect(rows.map((row) => row.speaker)).toEqual(["User", "System:rate-limit"]);
    expect(rows[1].text).toContain("ChatGPT usage limit reached");
    expect(rows[1].text).toContain("10:00 UTC");
    expect(result.text).toContain("[System:rate-limit | seq=2");
    expect(result.text).not.toContain("mode on");
  });

  it("reads forward from `after` and, when the page stops short, says more follows from where it stopped", async () => {
    const { ctx, call } = fakeContext({
      "chat.history.page": {
        sessionKey: "agent:main:aa:1",
        messages: [message(8, "assistant", "part one")],
        latestSeq: 20,
        throughSeq: 8,
      },
    });
    const result = await tool("chat_read").run(ctx, { chat: "agent:main:aa:1", after: 7 });
    expect(call.mock.calls[0][1]).toMatchObject({ after: 7 });
    expect(result.structured).toMatchObject({ cursor: 8, more: true });
    expect(result.text).toContain("More follows: chat_read with after 8.");
  });

  it("keeps the saved audio transcript path and size after chat.history strips the agent instructions", async () => {
    const voiceRef = {
      workspaceId: "ws-main",
      path: "voice/recording.webm",
      fileName: "recording.webm",
      mimeType: "audio/webm",
      size: 64_000,
      origin: "voice-recorder" as const,
    };
    const transcriptPath = "attachments/transcripts/audio-transcript-mcp-1.txt";
    const base = appendAttachmentManifestToText("", [voiceRef]);
    const stored =
      `${base}\n\n` +
      `The attached audio transcript is saved at \`${transcriptPath}\` (15,100 UTF-8 bytes).\n\n` +
      "The transcript is this message: read it and respond to it. For a summary or analysis, use `summarise_file` with the path instead of loading the whole transcript into this chat.";
    const sanitized = sanitizeChatHistoryMessages([
      { role: "user", content: [{ type: "text", text: stored }], __playerOne: { id: "u-1", seq: 1 } },
    ]);
    const { ctx } = fakeContext({
      "chat.history.page": {
        sessionKey: "agent:main:aa:1",
        messages: sanitized,
        throughSeq: 1,
        latestSeq: 1,
      },
    });
    const result = await tool("chat_read").run(ctx, { chat: "agent:main:aa:1" });
    expect(result.text).toContain(`\`${transcriptPath}\` (15,100 UTF-8 bytes)`);
  });

  it("redacts credentials and clips an oversized message, saying so", async () => {
    const { ctx } = fakeContext({
      "chat.history.page": {
        sessionKey: "agent:main:aa:1",
        messages: [
          message(1, "user", "my key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"),
          message(2, "assistant", "y".repeat(MCP_BUDGET.textChars * 3)),
        ],
        latestSeq: 2,
        throughSeq: 2,
      },
    });
    const result = await tool("chat_read").run(ctx, { chat: "agent:main:aa:1" });
    expect(result.text).not.toContain("sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789");
    const rows = (result.structured as { messages: Array<{ text: string }> }).messages;
    expect(rows[1].text.length).toBeLessThan(MCP_BUDGET.textChars * 2);
    expect(rows[1].text).toContain("is truncated at");
  });

  it("tells the harness to start again when the chat changed under its cursor", async () => {
    const { ctx } = fakeContext({
      "chat.history.page": {
        sessionKey: "agent:main:aa:1",
        messages: [],
        latestSeq: 3,
        throughSeq: 3,
        resetRequired: true,
        resetReason: "cursor_ahead",
      },
    });
    const error = await tool("chat_read")
      .run(ctx, { chat: "agent:main:aa:1", after: 9 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpToolError);
    expect(error).toMatchObject({ code: "invalid_argument" });
    expect((error as Error).message).toContain("without `after`");
  });
});

describe("decisions_list", () => {
  const request = (id: string, createdAt: string, extra: Record<string, unknown> = {}) => ({
    id,
    token: "reply-token-must-not-leak",
    question: `Approve ${id}?`,
    source: { kind: "agent", agentId: "ops" },
    urgency: "normal",
    createdAt,
    ...extra,
  });

  it("asks for pending decisions newest first, and hands back the newest as the cursor", async () => {
    const { ctx, call } = fakeContext({
      "operator.listRequests": {
        requests: [
          request("r2", "2026-09-23T10:01:00.000Z", { context: "The deploy is ready." }),
          request("r1", "2026-09-23T10:00:00.000Z"),
        ],
      },
    });
    const result = await tool("decisions_list").run(ctx, {});
    expect(call).toHaveBeenCalledWith("operator.listRequests", {
      status: "pending",
      limit: MCP_BUDGET.decisionsListRows,
    });
    const structured = result.structured as { decisions: Array<Record<string, unknown>>; cursor: string };
    expect(structured.decisions[0]).toEqual({
      id: "r2",
      question: "Approve r2?",
      context: "The deploy is ready.",
      from: "agent ops",
      urgency: "normal",
      createdAt: "2026-09-23T10:01:00.000Z",
    });
    expect(JSON.stringify(result)).not.toContain("reply-token-must-not-leak");

    // The cursor round-trips to the newest request's own (createdAt, id).
    await tool("decisions_list").run(ctx, { after: structured.cursor });
    expect(call.mock.calls[1][1]).toEqual({
      status: "pending",
      limit: MCP_BUDGET.decisionsListRows,
      after: { createdAt: "2026-09-23T10:01:00.000Z", id: "r2" },
    });
  });

  it("with a cursor, hands back the last (newest) of the forward page, or the same cursor when nothing is new", async () => {
    const first = fakeContext({ "operator.listRequests": { requests: [request("r1", "2026-09-23T10:00:00.000Z")] } });
    const cursor = (await tool("decisions_list").run(first.ctx, {})).structured?.cursor as string;

    const forward = fakeContext({
      "operator.listRequests": {
        requests: [request("r2", "2026-09-23T10:01:00.000Z"), request("r3", "2026-09-23T10:02:00.000Z")],
      },
    });
    const next = (await tool("decisions_list").run(forward.ctx, { after: cursor })).structured?.cursor as string;
    const again = fakeContext({ "operator.listRequests": { requests: [] } });
    await tool("decisions_list").run(again.ctx, { after: next });
    expect(again.call.mock.calls[0][1]).toMatchObject({ after: { createdAt: "2026-09-23T10:02:00.000Z", id: "r3" } });

    const idle = await tool("decisions_list").run(again.ctx, { after: next });
    expect(idle.structured?.cursor).toBe(next);
    expect(idle.text).toContain("No new decisions.");
  });

  it("leaves out a bell that expects no reply, which is not a decision, and still moves the cursor past it", async () => {
    const { ctx } = fakeContext({
      "operator.listRequests": {
        requests: [
          request("bell", "2026-09-23T10:02:00.000Z", { expectReply: false }),
          request("asked", "2026-09-23T10:01:00.000Z", { expectReply: true }),
          request("before-the-column", "2026-09-23T10:00:00.000Z"),
        ],
      },
    });
    const result = await tool("decisions_list").run(ctx, {});
    const structured = result.structured as { decisions: Array<{ id: string }>; cursor: string };
    expect(structured.decisions.map((decision) => decision.id)).toEqual(["asked", "before-the-column"]);
    expect(result.text).not.toContain("bell");
    const forward = fakeContext({ "operator.listRequests": { requests: [] } });
    await tool("decisions_list").run(forward.ctx, { after: structured.cursor });
    expect(forward.call.mock.calls[0][1]).toMatchObject({
      after: { createdAt: "2026-09-23T10:02:00.000Z", id: "bell" },
    });
  });

  it("refuses a cursor it did not hand out", async () => {
    const { ctx, call } = fakeContext({ "operator.listRequests": { requests: [] } });
    for (const after of [
      "not-a-cursor",
      Buffer.from("[1,2]").toString("base64url"),
      Buffer.from("{}").toString("base64url"),
    ]) {
      await expect(tool("decisions_list").run(ctx, { after })).rejects.toMatchObject({ code: "invalid_argument" });
    }
    expect(call).not.toHaveBeenCalled();
  });
});

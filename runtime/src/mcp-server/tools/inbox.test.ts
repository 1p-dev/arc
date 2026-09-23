import { describe, expect, it, vi } from "vitest";
import type { ApiKeyCaller } from "../../gateway/api-key-caller.js";
import { MCP_BUDGET } from "../budget.js";
import type { McpToolContext } from "../tool-definition.js";
import { INBOX_TOOLS } from "./inbox.js";

/**
 * The `inbox` tool against a fake `ctx.call`: what it asks `inbox.read` for
 * (the RPC decides whose inbox and what is in it, from the key), and what the
 * harness reads back.
 */

const CALLER: ApiKeyCaller = {
  keyId: "ak_test",
  contactId: "contact_test",
  displayName: "Claude Code",
  scopes: ["mcp.read"],
  allowedMethods: new Set(),
};

function fakeContext(answer: unknown) {
  const call = vi.fn(async (method: string, _params: Record<string, unknown>) => {
    if (method !== "inbox.read") {
      throw new Error(`unexpected call ${method}`);
    }
    return answer;
  });
  return { ctx: { caller: CALLER, call } as unknown as McpToolContext, call };
}

const [inbox] = INBOX_TOOLS;

describe("inbox", () => {
  it("is one mcp.read tool that reaches inbox.read and nothing else", () => {
    expect(INBOX_TOOLS.map((tool) => [tool.name, tool.scope, [...tool.methods]])).toEqual([
      ["inbox", "mcp.read", ["inbox.read"]],
    ]);
  });

  it("asks for the budget's rows and bytes, passes the cursor through, and never names the harness", async () => {
    const { ctx, call } = fakeContext({ rows: [], cursor: "1000", more: false });

    await inbox.run(ctx, { after: "900.0a1b2c3d.4" });
    await inbox.run(ctx, {});

    expect(call.mock.calls[0]).toEqual([
      "inbox.read",
      { after: "900.0a1b2c3d.4", limit: MCP_BUDGET.inboxRows, maxBytes: MCP_BUDGET.inboxMaxBytes },
    ]);
    expect(call.mock.calls[1]).toEqual([
      "inbox.read",
      { limit: MCP_BUDGET.inboxRows, maxBytes: MCP_BUDGET.inboxMaxBytes },
    ]);
  });

  it("shows each message with its chat, agent and speaker, clipped, and the cursor to pass next", async () => {
    const long = "x".repeat(MCP_BUDGET.textChars * 3);
    const { ctx } = fakeContext({
      rows: [
        {
          chat: "agent:ops:mcp:default:direct:ak_test",
          agent: "ops",
          speaker: "Agent",
          text: "CI is red on main; please fix the build.",
          seq: 1,
          ts: 1000,
        },
        { chat: "agent:research:aa:1", agent: "research", speaker: "Agent", text: long, seq: 4, ts: 1100 },
      ],
      cursor: "1500",
      more: false,
    });

    const result = await inbox.run(ctx, {});

    expect(result.structured).toMatchObject({
      cursor: "1500",
      more: false,
      messages: [
        {
          chat: "agent:ops:mcp:default:direct:ak_test",
          agent: "ops",
          speaker: "Agent",
          text: "CI is red on main; please fix the build.",
        },
        { chat: "agent:research:aa:1", agent: "research" },
      ],
    });
    const messages = (result.structured as { messages: Array<{ text: string }> }).messages;
    expect(messages[1].text.length).toBeLessThan(long.length);
    expect(messages[1].text).toContain("truncated");
    expect(result.text).toContain("chat: agent:ops:mcp:default:direct:ak_test");
    expect(result.text).toContain("CI is red on main; please fix the build.");
    expect(result.text).toContain('inbox with after "1500"');
    expect(result.text).toContain("chat_send");
  });

  it("says when more is waiting, and names a chat whose new messages did not fit", async () => {
    const { ctx } = fakeContext({
      rows: [
        { chat: "agent:ops:mcp:default:direct:ak_test", agent: "ops", speaker: "Agent", text: "one", seq: 1, ts: 5 },
      ],
      cursor: "5.0a1b2c3d.1",
      more: true,
      truncated: ["agent:research:aa:1"],
    });

    const result = await inbox.run(ctx, { after: "4" });

    expect(result.structured).toMatchObject({ more: true, cursor: "5.0a1b2c3d.1", truncated: ["agent:research:aa:1"] });
    expect(result.text).toContain('More is waiting: inbox with after "5.0a1b2c3d.1" now.');
    expect(result.text).toContain(
      "Chat agent:research:aa:1 has more new messages than fit here: read it with chat_read.",
    );
  });

  it("answers an empty inbox plainly and keeps the cursor it was given when the RPC returns none", async () => {
    const { ctx } = fakeContext({ rows: [], more: false });

    const result = await inbox.run(ctx, { after: "42" });

    expect(result.text).toContain("Nothing new for you.");
    expect(result.structured).toMatchObject({ messages: [], cursor: "42", more: false });
  });
});

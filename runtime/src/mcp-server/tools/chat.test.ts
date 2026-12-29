import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ApiKeyCaller } from "../../gateway/api-key-caller.js";
import { McpToolError, type McpToolContext, type McpToolDefinition } from "../tool-definition.js";
import { CHAT_TOOLS } from "./chat.js";

/**
 * Lane 2's tools against a fake `McpToolContext`: each is one call onto its
 * RPC, with the arguments the RPC takes and nothing that could name somebody
 * (private-repo/1p/plans/easy-mcp/PLAN.md, decisions 2 and 3). Who is speaking is the
 * RPC's to decide from the caller, and the RPCs are pinned where they live.
 */

const CALLER: ApiKeyCaller = {
  keyId: "ak_laptop",
  contactId: "contact_laptop",
  displayName: "Claude Code (laptop)",
  scopes: ["mcp.chat", "mcp.decide", "mcp.notify"],
  allowedMethods: new Set(["sessions.create", "chat.send", "operator.respondToRequest", "operator.notify"]),
};

function tool(name: string): McpToolDefinition {
  const found = CHAT_TOOLS.find((candidate) => candidate.name === name);
  if (!found) {
    throw new Error(`no tool ${name}`);
  }
  return found;
}

function fakeContext(answer: unknown) {
  const call = vi.fn(async () => answer);
  const ctx: McpToolContext = { caller: CALLER, call: call as McpToolContext["call"] };
  return { ctx, call };
}

/** The arguments as the server would hand them over: validated against the tool's schema. */
function args(definition: McpToolDefinition, raw: Record<string, unknown>): Record<string, unknown> {
  return z.object(definition.inputSchema).parse(raw);
}

describe("the chat tools", () => {
  it("are four, each behind its scope and allowed exactly the method it calls", () => {
    expect(CHAT_TOOLS.map(({ name, scope, methods }) => ({ name, scope, methods }))).toEqual([
      { name: "chat_start", scope: "mcp.chat", methods: ["sessions.create"] },
      { name: "chat_send", scope: "mcp.chat", methods: ["chat.send"] },
      { name: "decision_answer", scope: "mcp.decide", methods: ["operator.respondToRequest"] },
      { name: "notify_operator", scope: "mcp.notify", methods: ["operator.notify"] },
    ]);
  });

  it("take no argument that could name the speaker or the answerer", () => {
    for (const definition of CHAT_TOOLS) {
      for (const field of ["from", "via", "source", "author", "remoteAuthor", "inputProvenance"]) {
        expect(Object.keys(definition.inputSchema), definition.name).not.toContain(field);
      }
    }
  });
});

describe("chat_start", () => {
  it("creates an operator-shaped chat for the agent, filed under the project, and sends the first message", async () => {
    const definition = tool("chat_start");
    const { ctx, call } = fakeContext({
      key: "agent:research:aa:returned",
      status: "started",
      sessionKey: "agent:research:aa:returned",
      cursor: 4,
    });

    const result = await definition.run(
      ctx,
      args(definition, { agent: "research", message: "what did we decide about pricing?", project: "proj_1" }),
    );

    expect(call).toHaveBeenCalledTimes(1);
    const [method, params] = call.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(method).toBe("sessions.create");
    expect(params).toMatchObject({
      agentId: "research",
      message: "what did we decide about pricing?",
      projectId: "proj_1",
    });
    expect(String(params.key)).toMatch(/^agent:research:aa:[0-9a-f-]{36}$/);
    expect(result.structured).toEqual({ chat: "agent:research:aa:returned", status: "started", cursor: 4 });
    expect(result.text).toContain('chat_read(chat: "agent:research:aa:returned", after: 4)');
  });

  it("files nothing when no project is named, and says when the message did not go", async () => {
    const definition = tool("chat_start");
    const { ctx, call } = fakeContext({ key: "agent:research:aa:x", runError: { message: "send blocked" } });

    const result = await definition.run(ctx, args(definition, { agent: "research", message: "hi" }));

    const [, params] = call.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(params).not.toHaveProperty("projectId");
    expect(result.structured).toEqual({ chat: "agent:research:aa:x", status: "not_delivered" });
    expect(result.text).toContain("send blocked");
  });
});

describe("chat_send", () => {
  it("sends into the chat with the harness's retry key, and hands back the cursor", async () => {
    const definition = tool("chat_send");
    const { ctx, call } = fakeContext({ status: "queued", sessionKey: "agent:main:aa:1", cursor: 12 });

    const result = await definition.run(
      ctx,
      args(definition, { chat: "agent:main:aa:1", message: "the build is green", id: "retry-1" }),
    );

    expect(call).toHaveBeenCalledWith("chat.send", {
      sessionKey: "agent:main:aa:1",
      message: "the build is green",
      idempotencyKey: "retry-1",
    });
    expect(result.structured).toEqual({ chat: "agent:main:aa:1", status: "queued", cursor: 12 });
  });

  it("makes its own retry key when none is given, and says so plainly for a duplicate", async () => {
    const definition = tool("chat_send");
    const { ctx, call } = fakeContext({ status: "duplicate", sessionKey: "agent:main:aa:1", cursor: 12 });

    const result = await definition.run(ctx, args(definition, { chat: "agent:main:aa:1", message: "again" }));

    const [, params] = call.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(String(params.idempotencyKey)).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.text).toContain("already delivered");
  });

  it("says a /model message was answered by Player One itself, with the chat's own sentence", async () => {
    const definition = tool("chat_send");
    const notice = "Model set to anthropic/claude-sonnet-5-5 for this chat.";
    const { ctx } = fakeContext({ status: "handled", sessionKey: "agent:main:aa:1", cursor: 12, notice });

    const result = await definition.run(
      ctx,
      args(definition, { chat: "agent:main:aa:1", message: "/model anthropic/claude-sonnet-5-5" }),
    );

    expect(result.text).toContain(notice);
    expect(result.text).toContain("no agent was sent this message");
    expect(result.text).not.toContain("answering now");
    expect(result.structured).toEqual({ chat: "agent:main:aa:1", status: "handled", cursor: 12, notice });
  });

  it("passes a refusal through as the tool's error", async () => {
    const definition = tool("chat_send");
    const ctx: McpToolContext = {
      caller: CALLER,
      call: vi.fn(async () => {
        throw new McpToolError("not_found", "chat not found: agent:main:aa:nobody");
      }) as McpToolContext["call"],
    };

    await expect(
      definition.run(ctx, args(definition, { chat: "agent:main:aa:nobody", message: "hello" })),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("decision_answer", () => {
  it("answers by id with the answer and nothing else", async () => {
    const definition = tool("decision_answer");
    const { ctx, call } = fakeContext({ ok: true, sourceHandled: true });

    const result = await definition.run(ctx, args(definition, { id: "op_1", answer: "approve" }));

    expect(call).toHaveBeenCalledWith("operator.respondToRequest", { requestId: "op_1", answer: "approve" });
    expect(result.structured).toEqual({ id: "op_1", answered: true, delivered: true });
  });
});

describe("notify_operator", () => {
  it("sends the text at the urgency given, normal by default", async () => {
    const definition = tool("notify_operator");
    const { ctx, call } = fakeContext({ notified: true, channels: ["in-app", "telegram"] });

    const result = await definition.run(ctx, args(definition, { text: "CI is red on main" }));
    await definition.run(
      ctx,
      args(definition, { text: "CI is red on main", urgency: "critical", reason: "Main is red." }),
    );
    await definition.run(
      ctx,
      args(definition, { text: "Deploy blocked", urgency: "urgent", reason: "Need approval." }),
    );

    expect(call.mock.calls).toEqual([
      ["operator.notify", { message: "CI is red on main", urgency: "normal" }],
      ["operator.notify", { message: "CI is red on main", urgency: "critical", reason: "Main is red." }],
      ["operator.notify", { message: "Deploy blocked", urgency: "urgent", reason: "Need approval." }],
    ]);
    expect(result.text).toBe("Notified the operator on in-app, telegram.");
    expect(() => args(definition, { text: "x", urgency: "whenever" })).toThrow();
  });

  it("reports Inbox recording and active mode when no alert channel was pinged", async () => {
    const definition = tool("notify_operator");
    const note =
      "Recorded in the operator's Inbox. No channel was pinged because the operator's active mode (Sleep) does not send alerts for low notices. Do not resend.";
    const { ctx } = fakeContext({
      notified: true,
      inInbox: true,
      channels: [],
      mode: "Sleep",
      note,
    });

    const result = await definition.run(ctx, args(definition, { text: "Quiet note", urgency: "low" }));
    expect(result.text).toBe(note);
    expect(result.structured).toEqual({
      notified: true,
      inInbox: true,
      channels: [],
      mode: "Sleep",
      note,
    });
  });
});

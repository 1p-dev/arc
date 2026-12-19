import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { currentTurnUseScope } from "../agents/turn-use-scope.js";
import type { ApiKeyCaller } from "../gateway/api-key-caller.js";
import type { TurnOrigin } from "../sessions/message-origin.js";
import { buildApiKeyCaller, isHarnessKey, toolsForScopes } from "./caller.js";
import type { McpSessionActor } from "./session-actor.js";
import { defineMcpTool, MCP_ANY_SCOPE, type McpSessionToolDefinition, McpToolError } from "./tool-definition.js";
import { createMcpToolContext, runMcpSessionTool, runMcpTool, toMcpToolError } from "./tool-runner.js";
import { MCP_TOOLS } from "./tools/index.js";

// The key store, as the operator-key door reads a key's owner switch (T-1207): ak_owner carries `mcp.owner`.
const keys = vi.hoisted(() => ({ scopes: new Map<string, string[]>() }));
vi.mock("../gateway/api-keys-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/api-keys-store.js")>()),
  resolveLiveApiKeyById: (id: string) => {
    const scopes = keys.scopes.get(id);
    return scopes ? { id, scopes } : null;
  },
}));

// Session row origins for between-turns harness MCP calls (T-1208).
const sessionOrigins = vi.hoisted(() => new Map<string, "operator" | "contact" | undefined>());
vi.mock("../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-origin.js")>()),
  readSessionOrigin: (sessionKey: string) => sessionOrigins.get(sessionKey),
}));

const CALLER: ApiKeyCaller = {
  keyId: "ak_test",
  contactId: "contact_test",
  displayName: "Claude Code",
  scopes: ["mcp.read"],
  allowedMethods: new Set(["agents.list", "chat.send"]),
};

/** A refusal as `dispatchGatewayMethodAs` throws one: the sentence, and the code beside it. */
function refusal(message: string, gatewayCode?: string): Error {
  return Object.assign(new Error(message), gatewayCode === undefined ? {} : { gatewayCode });
}

const echo = defineMcpTool({
  name: "echo_test",
  description: "test",
  scope: "mcp.read",
  methods: ["agents.list"],
  inputSchema: { value: z.string() },
  async run(ctx, args) {
    const payload = await ctx.call<{ value: string }>("agents.list", { value: args.value });
    return { text: payload.value, structured: { value: payload.value } };
  },
});

describe("a tool's gateway calls", () => {
  it("reach only the methods the tool declares, even when the key's allowlist has more", async () => {
    const dispatch = vi.fn(async () => ({}));
    const ctx = createMcpToolContext(echo, CALLER, dispatch);

    // chat.send is in the key's allowlist (another tool's method), not in this tool's.
    const refused = await ctx.call("chat.send", {}).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(McpToolError);
    expect(refused).toMatchObject({ code: "unavailable" });
    expect(dispatch).not.toHaveBeenCalled();

    await ctx.call("agents.list", { a: 1 });
    expect(dispatch).toHaveBeenCalledWith("agents.list", { a: 1 }, CALLER);
  });

  it.each([
    ["a tool code passes through", "not_found", "not_found"],
    ["missing_scope passes through", "missing_scope", "missing_scope"],
    ["invalid_argument passes through", "invalid_argument", "invalid_argument"],
    ["unavailable passes through", "unavailable", "unavailable"],
    ["the gateway's INVALID_REQUEST is a bad argument", "INVALID_REQUEST", "invalid_argument"],
    ["the gateway's UNAVAILABLE is unavailable", "UNAVAILABLE", "unavailable"],
    ["a handler's own code is unavailable", "list_failed", "unavailable"],
    ["a name that is not here is not found", "memory_space_not_here", "not_found"],
    ["a space of another instance is not found", "memory_space_elsewhere", "not_found"],
    ["words that are no ref are a bad argument", "not_a_memory_ref", "invalid_argument"],
    ["a name several things share is a bad argument", "memory_space_ambiguous", "invalid_argument"],
    ["no code at all is unavailable", undefined, "unavailable"],
  ])("maps a refusal: %s", async (_label, gatewayCode, expected) => {
    const ctx = createMcpToolContext(echo, CALLER, async () => {
      throw refusal("the refusal's own sentence", gatewayCode);
    });
    const error = await ctx.call("agents.list", {}).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpToolError);
    expect(error).toMatchObject({ code: expected, message: "the refusal's own sentence" });
  });

  // Frank, 2026-11-20: every refusal returns a stable code. A runtime's own
  // code rides beside the tool code it falls under, so a harness can tell two
  // "not found"s apart without reading the sentence.
  it("keeps a runtime's own code as the refusal's reason, and answers it in the structured error", async () => {
    const result = await runMcpTool({
      tool: echo,
      caller: CALLER,
      args: { value: "hi" },
      dispatch: async () => {
        throw refusal(
          '"arc://other.example.com/x" names a memory space of another instance.',
          "memory_space_elsewhere",
        );
      },
    });
    expect(result.structuredContent).toEqual({
      code: "not_found",
      reason: "memory_space_elsewhere",
      message: '"arc://other.example.com/x" names a memory space of another instance.',
    });
  });

  it("keeps an McpToolError as it is", () => {
    const original = new McpToolError("not_found", "gone");
    expect(toMcpToolError(original)).toBe(original);
  });
});

describe("runMcpTool", () => {
  it("answers text and structured content", async () => {
    const result = await runMcpTool({
      tool: echo,
      caller: CALLER,
      args: { value: "hi" },
      dispatch: async (_method, params) => params,
    });
    expect(result).toEqual({
      content: [{ type: "text", text: "hi" }],
      structuredContent: { value: "hi" },
    });
  });

  it("forwards MCP image content blocks in CallToolResult when a tool returns them", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const imageTool = defineMcpTool({
      ...echo,
      name: "image_test",
      async run() {
        return {
          text: '{"encoding":"image"}',
          content: [
            { type: "text", text: '{"encoding":"image"}' },
            { type: "image", data: pngBase64, mimeType: "image/png" },
          ],
        };
      },
    });
    const result = await runMcpTool({
      tool: imageTool,
      caller: CALLER,
      args: {},
      dispatch: async () => ({}),
    });
    const validated = CallToolResultSchema.parse(result);
    expect(validated.content).toEqual([
      { type: "text", text: '{"encoding":"image"}' },
      { type: "image", data: pngBase64, mimeType: "image/png" },
    ]);
  });

  it("answers a refusal as a result with isError and a structured code, never a throw", async () => {
    const result = await runMcpTool({
      tool: echo,
      caller: CALLER,
      args: { value: "hi" },
      dispatch: async () => {
        throw refusal("No session for agent:main:x", "INVALID_REQUEST");
      },
    });
    expect(result).toEqual({
      content: [{ type: "text", text: "No session for agent:main:x" }],
      structuredContent: { code: "invalid_argument", message: "No session for agent:main:x" },
      isError: true,
    });
  });

  it("answers a fault in the tool itself as unavailable, without its internals", async () => {
    const broken = defineMcpTool({
      ...echo,
      name: "broken_test",
      async run() {
        throw new TypeError("cannot read properties of undefined (reading '/home/secret/path')");
      },
    });
    const result = await runMcpTool({ tool: broken, caller: CALLER, args: {}, dispatch: async () => ({}) });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: "unavailable" });
    expect(JSON.stringify(result)).not.toContain("/home/secret/path");
  });

  it("hands the tool what the route knows about the request", async () => {
    const seen: unknown[] = [];
    const describing = defineMcpTool({
      ...echo,
      name: "describe_test",
      async run(ctx) {
        seen.push(ctx.connection?.origin, await ctx.connection?.contactHandle());
        return { text: "ok" };
      },
    });
    const connection = { origin: "https://player-one.example.test", contactHandle: async () => "c-7kq2" };
    await runMcpTool({ tool: describing, caller: CALLER, args: {}, dispatch: async () => ({}), connection });
    expect(seen).toEqual(["https://player-one.example.test", "c-7kq2"]);
  });

  it("strips Symbol keys from structuredContent so the result passes MCP CallToolResultSchema", async () => {
    const marker = Symbol.for("player-one.sensitive-tool-result.v1");
    const source: Record<PropertyKey, unknown> = {
      status: "ok",
      url: "https://arc.example.com/webhooks/rn_Test0123456789ab",
    }; // secret-scan-ok: synthetic fixture
    Object.defineProperty(source, marker, { value: { version: 1 }, enumerable: true });
    const marked = defineMcpTool({
      ...echo,
      name: "marked_test",
      async run() {
        return { text: "ok", structured: source as Record<string, unknown> };
      },
    });
    const result = await runMcpTool({ tool: marked, caller: CALLER, args: {}, dispatch: async () => ({}) });
    const validated = CallToolResultSchema.parse(result);
    expect(validated.structuredContent).toEqual({
      status: "ok",
      url: "https://arc.example.com/webhooks/rn_Test0123456789ab",
    });
    expect(Object.getOwnPropertySymbols(validated.structuredContent ?? {})).toEqual([]);
    // Original object keeps its Symbol marker untouched.
    expect(Object.getOwnPropertySymbols(source)).toEqual([marker]);
  });
});

describe("a tool open to every key", () => {
  it("is listed whatever the key's scopes, and adds nothing to what the key may reach", () => {
    const anyTool = defineMcpTool({ ...echo, name: "any_test", scope: MCP_ANY_SCOPE, methods: [] });
    const tools = [echo, anyTool];
    expect(toolsForScopes(tools, ["mcp.memory"]).map((tool) => tool.name)).toEqual(["any_test"]);
    expect(toolsForScopes(tools, ["mcp.read"]).map((tool) => tool.name)).toEqual(["echo_test", "any_test"]);
    expect(toolsForScopes(tools, []).map((tool) => tool.name)).toEqual(["any_test"]);
  });
});

describe("the caller a key calls as", () => {
  const key = {
    id: "ak_harness",
    name: "Claude Code (laptop)",
    keyPrefix: "ek_x",
    scopes: ["mcp.read" as const],
    createdAt: 1,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    useCount: 0,
    storePreview: true,
    contactId: "contact_1",
    poolId: null,
    allowedModels: null,
  };

  it("may reach exactly the methods of the tools its scopes open", () => {
    const caller = buildApiKeyCaller(key, MCP_TOOLS);
    const readTools = toolsForScopes(MCP_TOOLS, ["mcp.read"]);
    expect(caller).toMatchObject({ keyId: "ak_harness", contactId: "contact_1", displayName: "Claude Code (laptop)" });
    expect([...(caller?.allowedMethods ?? [])].toSorted()).toEqual(
      [...new Set(readTools.flatMap((tool) => tool.methods))].toSorted(),
    );
    expect(caller?.allowedMethods.has("chat.send")).toBe(false);
  });

  it("is refused to a key that is not a harness key", () => {
    expect(isHarnessKey({ ...key, contactId: null })).toBe(false);
    expect(buildApiKeyCaller({ ...key, contactId: null }, MCP_TOOLS)).toBeNull();
    expect(isHarnessKey({ ...key, scopes: ["completions"] as never, contactId: "contact_1" })).toBe(false);
    expect(buildApiKeyCaller({ ...key, scopes: ["completions"] as never }, MCP_TOOLS)).toBeNull();
  });
});

describe("runMcpSessionTool and the turn it is for (T-1207)", () => {
  /** A session tool that reports the turn scope its call ran in, as a key door would read it. */
  const seesTurn: McpSessionToolDefinition = {
    name: "sees_turn",
    description: "reports the turn scope",
    inputSchema: {},
    async run() {
      return { text: JSON.stringify(currentTurnUseScope() ?? null) };
    },
  };

  function actorIn(origin: TurnOrigin, opts: { sessionKey?: string; runId?: string } = {}): McpSessionActor {
    const sessionKey = opts.sessionKey ?? "agent:main:harness-test";
    return {
      logId: "credential=hs_test",
      sessionKey,
      agentId: "main",
      speakerKey: sessionKey,
      requireStanding: () => "test",
      turn: () => ({ ...(opts.runId ? { runId: opts.runId } : {}), origin }),
    };
  }

  async function scopeOf(origin: TurnOrigin, opts: { sessionKey?: string; runId?: string } = {}): Promise<unknown> {
    const result = await runMcpSessionTool({ tool: seesTurn, actor: actorIn(origin, opts), args: {} });
    const first = result.content[0];
    return JSON.parse(first && "text" in first ? String(first.text) : "null");
  }

  it("runs a harness session's call as its operator turn: inside, so an account off for others still serves", async () => {
    // The door also carries the pool the session's chat pays from, for the side calls the tool makes.
    expect(await scopeOf({ origin: "operator", passedOn: false })).toMatchObject({
      unattended: false,
      outside: false,
      poolId: expect.any(String),
    });
  });

  it("runs a call made in an outsider's turn as outside, so an account off for others is passed over", async () => {
    expect(await scopeOf({ origin: "contact", passedOn: false })).toMatchObject({ unattended: false, outside: true });
  });

  it("runs a call made between turns (no origin recorded) as outside, as an unstamped turn is", async () => {
    sessionOrigins.delete("agent:main:harness-test");
    expect(await scopeOf({ passedOn: false })).toMatchObject({ unattended: false, outside: true });
  });

  it("between turns, reads sessionTurnUseContext: operator session stays inside, contact and unknown stay outside (T-1208)", async () => {
    const opSession = "agent:claude:acp:op-session";
    const contactSession = "agent:claude:acp:contact-session";
    const unknownSession = "agent:claude:acp:unknown-session";
    sessionOrigins.set(opSession, "operator");
    sessionOrigins.set(contactSession, "contact");
    sessionOrigins.delete(unknownSession);

    try {
      expect(await scopeOf({ passedOn: true }, { sessionKey: opSession })).toMatchObject({
        unattended: false,
        outside: false,
      });
      expect(await scopeOf({ passedOn: true }, { sessionKey: contactSession })).toMatchObject({
        unattended: false,
        outside: true,
      });
      expect(await scopeOf({ passedOn: true }, { sessionKey: unknownSession })).toMatchObject({
        unattended: false,
        outside: true,
      });
      // An active contact turn, refused turn, or unstamped active run on an operator session stays outside.
      expect(await scopeOf({ origin: "contact", passedOn: false }, { sessionKey: opSession })).toMatchObject({
        unattended: false,
        outside: true,
      });
      expect(await scopeOf({ sessionRefused: true, passedOn: false }, { sessionKey: opSession })).toMatchObject({
        unattended: false,
        outside: true,
      });
      expect(await scopeOf({ passedOn: true }, { sessionKey: opSession, runId: "active-unstamped-run" })).toMatchObject(
        {
          unattended: false,
          outside: true,
        },
      );
      expect(await scopeOf({ doorDefault: true, passedOn: false }, { sessionKey: opSession })).toMatchObject({
        unattended: false,
        outside: true,
      });
      expect(await scopeOf({ scheduledJobs: ["job-1"], passedOn: false }, { sessionKey: opSession })).toMatchObject({
        unattended: true,
        outside: true,
      });
    } finally {
      sessionOrigins.delete(opSession);
      sessionOrigins.delete(contactSession);
    }
  });
});

describe("runMcpTool and the turn a key's call is for (T-1207)", () => {
  const seesTurn = defineMcpTool({
    name: "sees_turn_key",
    description: "reports the turn scope",
    scope: "mcp.read",
    methods: [],
    inputSchema: {},
    async run() {
      return { text: JSON.stringify(currentTurnUseScope() ?? null) };
    },
  });

  async function scopeFor(keyId: string): Promise<unknown> {
    const result = await runMcpTool({
      tool: seesTurn,
      caller: { ...CALLER, keyId },
      args: {},
      dispatch: async () => ({}),
    });
    const first = result.content[0];
    return JSON.parse(first && "text" in first ? String(first.text) : "null");
  }

  it("runs the operator's own harness key (its owner switch) as inside, so its search keeps its decision account", async () => {
    keys.scopes.set("ak_owner", ["mcp.read", "mcp.owner"]);
    expect(await scopeFor("ak_owner")).toEqual({ unattended: false, outside: false });
  });

  it("runs any other key as outside, so an account off for others is passed over", async () => {
    keys.scopes.set("ak_other", ["mcp.read"]);
    expect(await scopeFor("ak_other")).toEqual({ unattended: false, outside: true });
    expect(await scopeFor("ak_gone")).toEqual({ unattended: false, outside: true });
  });
});

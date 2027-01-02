/**
 * The agent tool door (`agent-tool-door.ts`) as a harness's session MCP opens
 * it: a list with no one tool named, a fixed deny list no allow lifts, the
 * per-agent allowlist as a ceiling, and the owner-only tools dropped for a
 * caller that is not the owner. `/tools/invoke` sets none of these and keeps
 * its own suite (`tools-invoke-http.test.ts`), which this extraction left
 * unchanged.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";

const built = vi.hoisted(() => ({
  contexts: [] as Array<Record<string, unknown>>,
  harness: "agent:claude:acp:11111111-1111-4111-8111-111111111111",
  entries: new Map<string, Record<string, unknown>>(),
}));

// The harness session's own row: an ACP session of the `claude` harness.
vi.mock("./session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils.js")>()),
  loadSessionEntry: (sessionKey: string) => ({
    cfg: {},
    storePath: "",
    store: {},
    canonicalKey: sessionKey,
    entry:
      built.entries.get(sessionKey) ??
      (sessionKey === built.harness ? { sessionId: "s-harness", acp: { agent: "claude" } } : undefined),
  }),
}));

const warned = vi.hoisted(() => [] as string[]);

vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: (message: string) => {
    warned.push(message);
  },
}));

vi.mock("../plugins/tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/tools.js")>()),
  getPluginToolMeta: () => undefined,
}));

// The standalone set, cut to the names these cases are about.
vi.mock("../agents/player-one-tools.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/player-one-tools.js")>();
  const tool = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: name }] }),
    ...extra,
  });
  return {
    ...actual,
    createPlayerOneTools: (ctx: Record<string, unknown>) => {
      built.contexts.push(ctx);
      return [
        tool("teammate"),
        tool("agents_list"),
        tool("web_fetch"),
        tool("sessions_spawn"),
        tool("cron"),
        tool("connections", { ownerOnly: true }),
        tool("oc_vault"),
        tool("oc_vault_manage"),
        // The runtime's own spellings of core tools (`createPlayerOneTools` renames them `oc_<name>`).
        tool("oc_sessions_send"),
        tool("oc_browser"),
      ];
    },
  };
});

const { openAgentToolDoor } = await import("./agent-tool-door.js");
const { invokeAgentDoorTool } = await import("./agent-tool-door-invoke.js");

const HARNESS = built.harness;

function names(door: ReturnType<typeof openAgentToolDoor>): string[] {
  return door.ok ? door.tools.map((tool) => tool.name).toSorted() : [`refused:${door.error.type}`];
}

beforeEach(() => {
  built.contexts = [];
  built.entries.clear();
});

describe("the agent tool door, as a harness's session MCP opens it", () => {
  it("never serves a name on its own deny list, though gateway.tools.allow lifts it and the agent's policy allows it", () => {
    const cfg = {
      agents: { list: [{ id: "claude", tools: { allow: ["*"] } }] },
      gateway: { tools: { allow: ["sessions_spawn", "cron"] } },
    } as unknown as PlayerOneConfig;

    const lifted = openAgentToolDoor({ cfg, sessionKey: HARNESS });
    expect(names(lifted)).toContain("sessions_spawn");

    const door = openAgentToolDoor({ cfg, sessionKey: HARNESS, deny: ["sessions_spawn", "cron", "web_fetch"] });
    expect(names(door)).not.toContain("sessions_spawn");
    expect(names(door)).not.toContain("cron");
    expect(names(door)).not.toContain("web_fetch");
  });

  // Security review of arc/ha-int, M5: the runtime registers core tools as `oc_<name>`, so a raw comparison let
  // them past a deny of their plain names, here and on /tools/invoke alike.
  it("never serves a denied tool under its oc_ spelling, from either side", () => {
    const cfg = {
      agents: { list: [{ id: "claude", tools: { allow: ["*"] } }] },
    } as unknown as PlayerOneConfig;
    const plainDeny = openAgentToolDoor({
      cfg,
      sessionKey: HARNESS,
      deny: ["browser", "oc_vault"],
    });
    expect(names(plainDeny)).not.toContain("oc_browser");
    expect(names(plainDeny)).not.toContain("oc_vault");
    // The HTTP door's own list names sessions_send; the tool is registered as oc_sessions_send.
    expect(names(openAgentToolDoor({ cfg, sessionKey: HARNESS }))).not.toContain("oc_sessions_send");
    const prefixedDeny = openAgentToolDoor({
      cfg,
      sessionKey: HARNESS,
      deny: ["oc_web_fetch", "OC_Cron"],
    });
    expect(names(prefixedDeny)).not.toContain("web_fetch");
    expect(names(prefixedDeny)).not.toContain("cron");
  });

  it("matches the deny list by name in any case and spacing", () => {
    const cfg = { agents: { list: [{ id: "claude", tools: { allow: ["*"] } }] } } as unknown as PlayerOneConfig;
    const door = openAgentToolDoor({ cfg, sessionKey: HARNESS, deny: [" Web_Fetch "] });
    expect(names(door)).not.toContain("web_fetch");
  });

  it("serves nothing to an agent with no policy entry once the allowlist is its ceiling", () => {
    const cfg = { agents: { list: [{ id: "main" }] } } as unknown as PlayerOneConfig;

    expect(names(openAgentToolDoor({ cfg, sessionKey: HARNESS, clampToAgentAllowlist: true }))).toEqual([]);
  });

  it("serves only what the agent's own allowlist names, with the runtime floor", () => {
    const cfg = {
      agents: { list: [{ id: "claude", tools: { allow: ["agents_list"] } }] },
    } as unknown as PlayerOneConfig;

    const door = openAgentToolDoor({ cfg, sessionKey: HARNESS, clampToAgentAllowlist: true });
    expect(names(door)).toContain("agents_list");
    expect(names(door)).not.toContain("web_fetch");
    expect(names(door)).not.toContain("oc_vault");
  });

  it("lists no Vault administration, as a named call is refused it", () => {
    const cfg = { agents: { list: [{ id: "claude", tools: { allow: ["*"] } }] } } as unknown as PlayerOneConfig;

    expect(names(openAgentToolDoor({ cfg, sessionKey: HARNESS }))).not.toContain("oc_vault_manage");
    const named = openAgentToolDoor({ cfg, sessionKey: HARNESS, toolName: "oc_vault_manage" });
    expect(named.ok ? "" : named.error.type).toBe("vault_boundary");
    const shortNamed = openAgentToolDoor({ cfg, sessionKey: HARNESS, toolName: "vault_manage" });
    expect(shortNamed.ok ? "" : shortNamed.error.type).toBe("vault_boundary");
    // Refused before the tool set is built: a named boundary costs nothing.
    expect(built.contexts).toHaveLength(1);
  });

  it("drops the owner-only tools for a caller it knows is not the owner, and keeps them for one that states no turn", () => {
    const cfg = { agents: { list: [{ id: "claude", tools: { allow: ["*"] } }] } } as unknown as PlayerOneConfig;

    expect(names(openAgentToolDoor({ cfg, sessionKey: HARNESS }))).toContain("connections");
    const notOwner = openAgentToolDoor({ cfg, sessionKey: HARNESS, turn: { senderIsOwner: false } });
    expect(names(notOwner)).not.toContain("connections");
  });

  // instance.example.com, 21 Nov 2026: every harness turn logged two "owner-only tools not built for this run" lines, for the
  // global tools.profile and the seeded agent's allowlist, though a session MCP is never the owner.
  it("says nothing of the owner-only tools a harness's session MCP never gets", () => {
    const cfg = {
      tools: { allow: ["read", "connections", "import_plan"] },
      agents: { list: [{ id: "claude", tools: { allow: ["read", "connections", "import_plan"] } }] },
    } as unknown as PlayerOneConfig;
    warned.length = 0;
    const notOwner = openAgentToolDoor({ cfg, sessionKey: HARNESS, turn: { senderIsOwner: false } });
    expect(names(notOwner)).not.toContain("connections");
    expect(warned.filter((message) => message.includes("owner-only"))).toEqual([]);
  });

  it("builds the tools for the turn it was given: its run, its origin, its sandbox and its exchange", () => {
    const cfg = { agents: { list: [{ id: "claude", tools: { allow: ["*"] } }] } } as unknown as PlayerOneConfig;
    const operatorDeviceTurn = {
      sessionKey: HARNESS,
      runId: "run-1",
      origin: { origin: "operator" as const, passedOn: false },
    };

    openAgentToolDoor({
      cfg,
      sessionKey: HARNESS,
      turn: {
        runId: "run-1",
        operatorDeviceTurn,
        sandboxed: false,
        senderIsOwner: false,
        teamChatChain: { id: "chain-1", hop: 2 },
      },
    });

    expect(built.contexts[0]).toMatchObject({
      agentSessionKey: HARNESS,
      runId: "run-1",
      operatorDeviceTurn,
      sandboxed: false,
      senderIsOwner: false,
      teamChatChain: { id: "chain-1", hop: 2 },
    });
  });

  it("refuses a session key shaped as an agent's that does not parse, rather than open it as main", () => {
    const cfg = { agents: { list: [{ id: "main", tools: { allow: ["*"] } }] } } as unknown as PlayerOneConfig;

    expect(names(openAgentToolDoor({ cfg, sessionKey: "agent:sbx" }))).toEqual(["refused:sandbox_boundary"]);
  });

  it("checks the stored session entry on ordinary-form keys for recorded session target authority", () => {
    const cfg = { agents: { list: [{ id: "main", tools: { allow: ["*"] } }] } } as unknown as PlayerOneConfig;
    const nativeChat = "agent:main:chat:native-1";
    const corruptTargetChat = "agent:main:chat:corrupt-target";
    const unconsentedSidekickChat = "agent:main:chat:sidekick-1";
    built.entries.set(corruptTargetChat, {
      sessionId: "s-corrupt",
      sessionTarget: { version: 99, kind: "harness" },
    });
    built.entries.set(unconsentedSidekickChat, {
      sessionId: "s-sidekick",
      acp: { agent: "antigravity" },
      sessionTarget: {
        version: 1,
        sessionKey: unconsentedSidekickChat,
        agentId: "main",
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "dev-box", nodeId: "node-no-consent" },
        recordedAt: 1,
      },
    });

    expect(names(openAgentToolDoor({ cfg, sessionKey: nativeChat }))).toContain("agents_list");
    expect(names(openAgentToolDoor({ cfg, sessionKey: corruptTargetChat }))).toEqual(["refused:agent_boundary"]);
    expect(names(openAgentToolDoor({ cfg, sessionKey: unconsentedSidekickChat }))).toEqual(["refused:agent_boundary"]);
  });
});

describe("invokeAgentDoorTool full JSON-schema validation for software callers", () => {
  const execute = vi.fn(async (_id: string, params: Record<string, unknown>) => ({
    content: [{ type: "text", text: JSON.stringify(params) }],
  }));
  const boundedTool = {
    name: "teammate_send",
    label: "teammate_send",
    description: "bounded probe",
    parameters: {
      type: "object",
      required: ["message"],
      properties: {
        message: { type: "string", minLength: 1, maxLength: 100 },
        reason: { type: "string", maxLength: 500 },
        mode: { type: "string", enum: ["fast", "careful"] },
        limit: { type: "number", minimum: 1, maximum: 50 },
      },
    },
    execute,
  };

  beforeEach(() => {
    execute.mockClear();
  });

  it("rejects oversized strings, wrong types, and invalid enums for software callers before executing the tool", async () => {
    const baseCall = {
      cfg: {} as PlayerOneConfig,
      tool: boundedTool as never,
      agentId: "main",
      sessionKey: "agent:main:main",
      toolCallId: "tc-1",
      turnOrigin: { origin: "api" as const, passedOn: false },
      strictSchemaValidation: true,
    };

    const oversized = await invokeAgentDoorTool({
      ...baseCall,
      args: { message: "ok", reason: "x".repeat(50_000) },
    });
    expect(oversized).toMatchObject({ ok: false, status: 400, error: { type: "tool_error" } });

    const wrongType = await invokeAgentDoorTool({
      ...baseCall,
      args: { message: "ok", limit: "fifty" },
    });
    expect(wrongType).toMatchObject({ ok: false, status: 400, error: { type: "tool_error" } });

    const badEnum = await invokeAgentDoorTool({
      ...baseCall,
      args: { message: "ok", mode: "reckless" },
    });
    expect(badEnum).toMatchObject({ ok: false, status: 400, error: { type: "tool_error" } });

    const missingReq = await invokeAgentDoorTool({
      ...baseCall,
      args: { reason: "no message" },
    });
    expect(missingReq).toMatchObject({
      ok: false,
      status: 400,
      error: { type: "tool_error", message: "teammate_send: missing required parameter: message" },
    });

    expect(execute).not.toHaveBeenCalled();
  });

  it("accepts valid arguments and preserves extra-property tolerance (#629) for software callers", async () => {
    const outcome = await invokeAgentDoorTool({
      cfg: {} as PlayerOneConfig,
      tool: boundedTool as never,
      agentId: "main",
      sessionKey: "agent:main:main",
      toolCallId: "tc-2",
      turnOrigin: { origin: "api", passedOn: false },
      strictSchemaValidation: true,
      args: { message: "hello", reason: "short", mode: "fast", limit: 10, extraField: "ignored" },
    });
    expect(outcome).toMatchObject({ ok: true });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("passes validated, coerced arguments to execute (numeric string and null where a string is wanted)", async () => {
    const baseCall = {
      cfg: {} as PlayerOneConfig,
      tool: boundedTool as never,
      agentId: "main",
      sessionKey: "agent:main:main",
      turnOrigin: { origin: "api" as const, passedOn: false },
      strictSchemaValidation: true,
    };

    const coercedNumber = await invokeAgentDoorTool({
      ...baseCall,
      toolCallId: "tc-coerce-num",
      args: { message: "hello", limit: "25" },
    });
    expect(coercedNumber).toMatchObject({ ok: true });
    expect(execute).toHaveBeenLastCalledWith("tc-coerce-num", expect.objectContaining({ message: "hello", limit: 25 }));
    expect(typeof execute.mock.calls.at(-1)?.[1]?.limit).toBe("number");

    const coercedNullString = await invokeAgentDoorTool({
      ...baseCall,
      toolCallId: "tc-coerce-null",
      args: { message: "hello", reason: null },
    });
    expect(coercedNullString).toMatchObject({ ok: true });
    expect(execute).toHaveBeenLastCalledWith(
      "tc-coerce-null",
      expect.objectContaining({ message: "hello", reason: "" }),
    );
    expect(typeof execute.mock.calls.at(-1)?.[1]?.reason).toBe("string");

    // Required minLength: 1 string receiving null coerces to "" and is rejected before execute.
    execute.mockClear();
    const rejectedNullRequired = await invokeAgentDoorTool({
      ...baseCall,
      toolCallId: "tc-reject-null",
      args: { message: null },
    });
    expect(rejectedNullRequired).toMatchObject({ ok: false, status: 400, error: { type: "tool_error" } });
    expect(execute).not.toHaveBeenCalled();
  });
});

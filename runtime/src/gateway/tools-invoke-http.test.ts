import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { runBeforeToolCallHook as runBeforeToolCallHookType } from "../agents/pi-tools.before-tool-call.js";
import { TOOLS_CODING } from "../agents/tools/policy/agent-tool-groups.js";

type RunBeforeToolCallHook = typeof runBeforeToolCallHookType;
type RunBeforeToolCallHookArgs = Parameters<RunBeforeToolCallHook>[0];
type RunBeforeToolCallHookResult = Awaited<ReturnType<RunBeforeToolCallHook>>;

const TEST_GATEWAY_TOKEN = "test-gateway-token-1234567890";

const hookMocks = vi.hoisted(() => ({
  resolveToolLoopDetectionConfig: vi.fn(() => ({ warnAt: 3 })),
  runBeforeToolCallHook: vi.fn(
    async (args: RunBeforeToolCallHookArgs): Promise<RunBeforeToolCallHookResult> => ({
      blocked: false,
      params: args.params,
    }),
  ),
}));

let cfg: Record<string, unknown> = {};
const requiredArgsToolCalls: Array<Record<string, unknown>> = [];
let lastCreatePlayerOneToolsContext: Record<string, unknown> | undefined;

// Perf: keep this suite pure unit. Mock heavyweight config/session modules.
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => cfg,
}));

vi.mock("../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions.js")>()),
  resolveMainSessionKey: (params?: {
    session?: { scope?: string; mainKey?: string };
    agents?: { list?: Array<{ id?: string; default?: boolean }> };
  }) => {
    if (params?.session?.scope === "global") {
      return "global";
    }
    const agents = params?.agents?.list ?? [];
    const rawDefault = agents.find((agent) => agent?.default)?.id ?? agents[0]?.id ?? "main";
    const agentId = (rawDefault ?? "main").trim().toLowerCase() || "main";
    const mainKeyRaw = (params?.session?.mainKey ?? "main").trim().toLowerCase();
    const mainKey = mainKeyRaw || "main";
    return `agent:${agentId}:${mainKey}`;
  },
}));

vi.mock("./auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth.js")>()),
  authorizeHttpGatewayConnect: async () => ({ ok: true as const, method: "token" as const }),
}));

vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: () => {},
}));

vi.mock("../plugins/tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/tools.js")>()),
  getPluginToolMeta: () => undefined,
}));

// Perf: the real tool factory instantiates many tools per request; for these HTTP
// routing/policy tests we only need a small set of tool names.
vi.mock("../agents/player-one-tools.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/player-one-tools.js")>();
  const toolInputError = (message: string) => {
    const err = new Error(message);
    err.name = "ToolInputError";
    return err;
  };
  const toolAuthorizationError = (message: string) => {
    const err = new Error(message) as Error & { status?: number };
    err.name = "ToolAuthorizationError";
    err.status = 403;
    return err;
  };

  const tools = [
    {
      name: "session_status",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ ok: true }),
    },
    {
      name: "agents_list",
      parameters: { type: "object", properties: { action: { type: "string" } } },
      execute: async () => ({ ok: true, result: [] }),
    },
    {
      name: "sessions_spawn",
      parameters: { type: "object", properties: {} },
      execute: async () => ({
        ok: true,
        route: {
          agentTo: lastCreatePlayerOneToolsContext?.agentTo,
          agentThreadId: lastCreatePlayerOneToolsContext?.agentThreadId,
        },
      }),
    },
    {
      name: "sessions_send",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ ok: true }),
    },
    // Core tools register under their `oc_` names (`createPlayerOneTools`): the HTTP deny list must hold for them too.
    {
      name: "oc_sessions_spawn",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ ok: true }),
    },
    {
      name: "oc_sessions_send",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ ok: true }),
    },
    {
      name: "oc_browser",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ ok: true, tool: "oc_browser" }),
    },
    {
      name: "oc_sessions_list",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ ok: true, tool: "oc_sessions_list" }),
    },
    {
      name: "oc_cron",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ ok: true, tool: "oc_cron" }),
    },
    {
      // Mirrors job_cancel (#638): declares required fields and dereferences
      // one of them, so a hole reaches it as `undefined` and it throws.
      name: "required_args_test",
      parameters: {
        type: "object",
        properties: { jobId: { type: "string" }, reason: { type: "string" } },
        required: ["jobId", "reason"],
      },
      execute: async (_id: string, params: Record<string, unknown>) => {
        requiredArgsToolCalls.push(params);
        return { ok: true, reason: (params.reason as string).slice(0, 4) };
      },
    },
    {
      name: "gateway",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        throw toolInputError("invalid args");
      },
    },
    {
      name: "tools_invoke_test",
      parameters: {
        type: "object",
        properties: {
          mode: { type: "string" },
        },
        required: ["mode"],
        additionalProperties: false,
      },
      execute: async (_toolCallId: string, args: unknown) => {
        const mode = (args as { mode?: unknown })?.mode;
        if (mode === "input") {
          throw toolInputError("mode invalid");
        }
        if (mode === "auth") {
          throw toolAuthorizationError("mode forbidden");
        }
        if (mode === "crash") {
          throw new Error("boom");
        }
        return { ok: true };
      },
    },
    {
      name: "diffs_compat_test",
      parameters: {
        type: "object",
        properties: {
          mode: { type: "string" },
          fileFormat: { type: "string" },
        },
        additionalProperties: false,
      },
      execute: async (_toolCallId: string, args: unknown) => {
        const input = (args ?? {}) as Record<string, unknown>;
        return {
          ok: true,
          observedFormat: input.format,
          observedFileFormat: input.fileFormat,
        };
      },
    },
    {
      name: "oc_vault",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ ok: true }),
    },
    {
      name: "oc_vault_manage",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ ok: true }),
    },
  ];

  return {
    ...actual,
    createPlayerOneTools: (ctx: Record<string, unknown>) => {
      lastCreatePlayerOneToolsContext = ctx;
      return tools;
    },
  };
});

vi.mock("../agents/pi-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/pi-tools.js")>()),
  resolveToolLoopDetectionConfig: hookMocks.resolveToolLoopDetectionConfig,
}));

vi.mock("../agents/pi-tools.before-tool-call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/pi-tools.before-tool-call.js")>()),
  runBeforeToolCallHook: hookMocks.runBeforeToolCallHook,
}));

const { handleToolsInvokeHttpRequest } = await import("./tools-invoke-http.js");

let pluginHttpHandlers: Array<(req: IncomingMessage, res: ServerResponse) => Promise<boolean>> = [];

let sharedPort = 0;
let sharedServer: ReturnType<typeof createServer> | undefined;

beforeAll(async () => {
  sharedServer = createServer((req, res) => {
    void (async () => {
      const handled = await handleToolsInvokeHttpRequest(req, res, {
        auth: { mode: "token", token: TEST_GATEWAY_TOKEN, allowTailscale: false },
      });
      if (handled) {
        return;
      }
      for (const handler of pluginHttpHandlers) {
        if (await handler(req, res)) {
          return;
        }
      }
      res.statusCode = 404;
      res.end("not found");
    })().catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });

  await new Promise<void>((resolve, reject) => {
    sharedServer?.once("error", reject);
    sharedServer?.listen(0, "127.0.0.1", () => {
      const address = sharedServer?.address() as AddressInfo | null;
      sharedPort = address?.port ?? 0;
      resolve();
    });
  });
});

afterAll(async () => {
  const server = sharedServer;
  if (!server) {
    return;
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
  sharedServer = undefined;
});

beforeEach(() => {
  delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
  delete process.env.PLAYER_ONE_GATEWAY_PASSWORD;
  pluginHttpHandlers = [];
  cfg = {};
  lastCreatePlayerOneToolsContext = undefined;
  hookMocks.resolveToolLoopDetectionConfig.mockClear();
  hookMocks.resolveToolLoopDetectionConfig.mockImplementation(() => ({ warnAt: 3 }));
  hookMocks.runBeforeToolCallHook.mockClear();
  hookMocks.runBeforeToolCallHook.mockImplementation(
    async (args: RunBeforeToolCallHookArgs): Promise<RunBeforeToolCallHookResult> => ({
      blocked: false,
      params: args.params,
    }),
  );
});

const resolveGatewayToken = (): string => TEST_GATEWAY_TOKEN;
const gatewayAuthHeaders = () => ({ authorization: `Bearer ${resolveGatewayToken()}` });

const allowRequiredArgsToolForMain = () => {
  cfg = {
    ...cfg,
    agents: {
      list: [{ id: "main", default: true, tools: { allow: ["required_args_test"] } }],
    },
  };
};

const allowAgentsListForMain = () => {
  cfg = {
    ...cfg,
    agents: {
      list: [
        {
          id: "main",
          default: true,
          tools: {
            allow: ["agents_list"],
          },
        },
      ],
    },
  };
};

const postToolsInvoke = async (params: {
  port: number;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
}) =>
  await fetch(`http://127.0.0.1:${params.port}/tools/invoke`, {
    method: "POST",
    headers: { "content-type": "application/json", ...params.headers },
    body: JSON.stringify(params.body),
  });

const withOptionalSessionKey = (body: Record<string, unknown>, sessionKey?: string) => ({
  ...body,
  ...(sessionKey ? { sessionKey } : {}),
});

const invokeAgentsList = async (params: { port: number; headers?: Record<string, string>; sessionKey?: string }) => {
  const body = withOptionalSessionKey({ tool: "agents_list", action: "json", args: {} }, params.sessionKey);
  return await postToolsInvoke({ port: params.port, headers: params.headers, body });
};

const invokeTool = async (params: {
  port: number;
  tool: string;
  args?: Record<string, unknown>;
  action?: string;
  headers?: Record<string, string>;
  sessionKey?: string;
}) => {
  const body: Record<string, unknown> = withOptionalSessionKey(
    {
      tool: params.tool,
      args: params.args ?? {},
    },
    params.sessionKey,
  );
  if (params.action) {
    body.action = params.action;
  }
  return await postToolsInvoke({ port: params.port, headers: params.headers, body });
};

const invokeAgentsListAuthed = async (params: { sessionKey?: string } = {}) =>
  invokeAgentsList({
    port: sharedPort,
    headers: gatewayAuthHeaders(),
    sessionKey: params.sessionKey,
  });

const invokeToolAuthed = async (params: {
  tool: string;
  args?: Record<string, unknown>;
  action?: string;
  sessionKey?: string;
}) =>
  invokeTool({
    port: sharedPort,
    headers: gatewayAuthHeaders(),
    ...params,
  });

const expectOkInvokeResponse = async (res: Response) => {
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.ok).toBe(true);
  return body as { ok: boolean; result?: Record<string, unknown> };
};

const setMainAllowedTools = (params: { allow: string[]; gatewayAllow?: string[]; gatewayDeny?: string[] }) => {
  cfg = {
    ...cfg,
    agents: {
      list: [{ id: "main", default: true, tools: { allow: params.allow } }],
    },
    ...(params.gatewayAllow || params.gatewayDeny
      ? {
          gateway: {
            tools: {
              ...(params.gatewayAllow ? { allow: params.gatewayAllow } : {}),
              ...(params.gatewayDeny ? { deny: params.gatewayDeny } : {}),
            },
          },
        }
      : {}),
  };
};

describe("POST /tools/invoke", () => {
  it("invokes a tool and returns {ok:true,result}", async () => {
    allowAgentsListForMain();
    const res = await invokeAgentsListAuthed({ sessionKey: "main" });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body).toHaveProperty("result");
    expect(lastCreatePlayerOneToolsContext?.allowMediaInvokeCommands).toBe(true);
    expect(hookMocks.runBeforeToolCallHook).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "agents_list",
        ctx: expect.objectContaining({
          agentId: "main",
          sessionKey: "agent:main:main",
          loopDetection: { warnAt: 3 },
        }),
      }),
    );
  });

  it("refuses a body that carries the input as `arguments` instead of `args`", async () => {
    // [BEHAVIOUR, tenant-1a2b3c4e 0.3.219 shakedown A11] The wrong key ran the
    // tool with an empty input and said nothing.
    allowAgentsListForMain();
    const res = await postToolsInvoke({
      port: sharedPort,
      headers: gatewayAuthHeaders(),
      body: { tool: "agents_list", action: "json", arguments: {}, sessionKey: "main" },
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(JSON.stringify(body)).toContain("body.args");
  });

  // #638. The agent-facing dispatch path validates against the tool's own
  // `parameters`; this loopback path did not, so the same tool had two contracts
  // depending on how it was called. A missing required field reached the handler
  // as `undefined` and surfaced as an opaque "tool execution failed" naming
  // neither the tool, the field, nor the fact that a parameter was missing --
  // indistinguishable from the tool being broken, and after whatever partial
  // state the handler managed before it threw.
  describe("required-field enforcement", () => {
    beforeEach(() => {
      requiredArgsToolCalls.length = 0;
    });

    it("refuses a missing required field by name, before the handler runs", async () => {
      allowRequiredArgsToolForMain();
      const res = await invokeToolAuthed({
        tool: "required_args_test",
        args: { jobId: "job-1" },
        sessionKey: "main",
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(body.error.message).toContain("required_args_test");
      expect(body.error.message).toContain("reason");
      expect(body.error.message).toContain("missing required parameter");
      // The whole point: the handler never saw the hole.
      expect(requiredArgsToolCalls).toHaveLength(0);
    });

    it("names every missing field, not just the first", async () => {
      allowRequiredArgsToolForMain();
      const res = await invokeToolAuthed({
        tool: "required_args_test",
        args: {},
        sessionKey: "main",
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.message).toContain("missing required parameters");
      expect(body.error.message).toContain("jobId");
      expect(body.error.message).toContain("reason");
      expect(requiredArgsToolCalls).toHaveLength(0);
    });

    it("runs the tool when every required field is present", async () => {
      allowRequiredArgsToolForMain();
      const res = await invokeToolAuthed({
        tool: "required_args_test",
        args: { jobId: "job-1", reason: "because" },
        sessionKey: "main",
      });

      expect(res.status).toBe(200);
      expect(requiredArgsToolCalls).toHaveLength(1);
    });

    it("still accepts an unknown extra property (#629 boundary, deliberately untouched)", async () => {
      allowRequiredArgsToolForMain();
      const res = await invokeToolAuthed({
        tool: "required_args_test",
        args: { jobId: "job-1", reason: "because", project_id: "somewhere-else" },
        sessionKey: "main",
      });

      expect(res.status).toBe(200);
      expect(requiredArgsToolCalls).toHaveLength(1);
    });

    // A script or job body written before the rename carries refs under the
    // old provider; the tool must see them as the agent path shows them.
    it("hands the tool a vault or connection ref under a pre-rename provider as player-one", async () => {
      allowRequiredArgsToolForMain();
      const res = await invokeToolAuthed({
        tool: "required_args_test",
        args: {
          jobId: "job-1",
          reason: "because",
          ref: { source: "vault", provider: "easy", id: "item-1" },
          connections: [{ source: "connection", provider: "openclaw", adapter: "google-workspace", id: "c-1" }],
        },
        sessionKey: "main",
      });

      expect(res.status).toBe(200);
      expect(requiredArgsToolCalls).toHaveLength(1);
      expect(requiredArgsToolCalls[0]?.ref).toEqual({ source: "vault", provider: "player-one", id: "item-1" });
      expect(requiredArgsToolCalls[0]?.connections).toEqual([
        { source: "connection", provider: "player-one", adapter: "google-workspace", id: "c-1" },
      ]);
    });

    it("leaves a tool that declares no required fields alone", async () => {
      allowAgentsListForMain();
      const res = await invokeAgentsListAuthed({ sessionKey: "main" });

      expect(res.status).toBe(200);
    });
  });

  it("opts direct gateway tool invocation into gateway subagent binding", async () => {
    allowAgentsListForMain();
    const res = await invokeAgentsListAuthed({ sessionKey: "main" });

    expect(res.status).toBe(200);
    expect(lastCreatePlayerOneToolsContext?.allowGatewaySubagentBinding).toBe(true);
  });

  it("rejects caller-supplied Engram session keys before constructing tools", async () => {
    cfg = {
      agents: {
        list: [
          { id: "main", default: true },
          { id: "engram", tools: { allow: ["agents_list"] } },
        ],
      },
    };

    const res = await invokeToolAuthed({
      tool: "agents_list",
      sessionKey: "agent:engram:sleep:test-memory:queue-1",
    });

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: {
        type: "reserved_agent_boundary",
      },
    });
    expect(lastCreatePlayerOneToolsContext).toBeUndefined();
  });

  it("blocks tool execution when before_tool_call rejects the invoke", async () => {
    setMainAllowedTools({ allow: ["tools_invoke_test"] });
    hookMocks.runBeforeToolCallHook.mockResolvedValueOnce({
      blocked: true,
      reason: "blocked by test hook",
    });

    const res = await invokeToolAuthed({
      tool: "tools_invoke_test",
      args: { mode: "ok" },
      sessionKey: "main",
    });

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: {
        type: "tool_call_blocked",
        message: "blocked by test hook",
      },
    });
  });

  it("uses before_tool_call adjusted params for HTTP tool execution", async () => {
    setMainAllowedTools({ allow: ["tools_invoke_test"] });
    hookMocks.runBeforeToolCallHook.mockImplementationOnce(async () => ({
      blocked: false,
      params: { mode: "rewritten" },
    }));

    const res = await invokeToolAuthed({
      tool: "tools_invoke_test",
      args: { mode: "input" },
      sessionKey: "main",
    });

    const body = await expectOkInvokeResponse(res);
    expect(body.result).toMatchObject({ ok: true });
  });

  it("supports tools.alsoAllow in profile and implicit modes", async () => {
    cfg = {
      ...cfg,
      agents: { list: [{ id: "main", default: true }] },
      tools: { profile: "minimal", alsoAllow: ["agents_list"] },
    };

    const resProfile = await invokeAgentsListAuthed({ sessionKey: "main" });

    expect(resProfile.status).toBe(200);
    const profileBody = await resProfile.json();
    expect(profileBody.ok).toBe(true);

    cfg = {
      ...cfg,
      tools: { alsoAllow: ["agents_list"] },
    };

    const resImplicit = await invokeAgentsListAuthed({ sessionKey: "main" });
    expect(resImplicit.status).toBe(200);
    const implicitBody = await resImplicit.json();
    expect(implicitBody.ok).toBe(true);
  });

  it("routes tools invoke before plugin HTTP handlers", async () => {
    const pluginHandler = vi.fn(async (_req: IncomingMessage, res: ServerResponse) => {
      res.statusCode = 418;
      res.end("plugin");
      return true;
    });
    allowAgentsListForMain();
    pluginHttpHandlers = [async (req, res) => pluginHandler(req, res)];

    const res = await invokeAgentsListAuthed({ sessionKey: "main" });

    expect(res.status).toBe(200);
    expect(pluginHandler).not.toHaveBeenCalled();
  });

  it("returns 404 when denylisted or blocked by tools.profile", async () => {
    cfg = {
      ...cfg,
      agents: {
        list: [
          {
            id: "main",
            default: true,
            tools: {
              deny: ["agents_list"],
            },
          },
        ],
      },
    };
    const denyRes = await invokeAgentsListAuthed({ sessionKey: "main" });
    expect(denyRes.status).toBe(404);

    allowAgentsListForMain();
    cfg = {
      ...cfg,
      tools: { profile: "minimal" },
    };

    const profileRes = await invokeAgentsListAuthed({ sessionKey: "main" });
    expect(profileRes.status).toBe(404);
  });

  it("says exec runs only inside a turn, rather than 'not available'", async () => {
    // The 0.3.202 shakedown (N4): `tools_list` reported exec force-loaded for
    // this session, `workspace_*` worked on this surface, and exec answered
    // "Tool not available: exec" -- which reads as a registry disagreement
    // rather than the surface boundary it is.
    cfg = {
      ...cfg,
      agents: {
        list: [{ id: "main", default: true, tools: { allow: ["exec"] } }],
      },
    };

    const res = await invokeToolAuthed({ tool: "exec", args: { command: "echo hi" }, sessionKey: "main" });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error.type).toBe("not_found");
    expect(body.error.message).not.toBe("Tool not available: exec");
    expect(body.error.message).toContain("runs only inside an agent turn");
    expect(body.error.message).toContain("chat.send");
    // The reported symptom is named, so the next reader does not re-diagnose it.
    expect(body.error.message).toContain("tools_list");
  });

  it("gives every coding tool the same answer, and an unknown name the plain one", async () => {
    cfg = {
      ...cfg,
      agents: {
        list: [{ id: "main", default: true, tools: { allow: [...TOOLS_CODING, "no_such_tool"] } }],
      },
    };

    for (const name of TOOLS_CODING) {
      const res = await invokeToolAuthed({ tool: name, sessionKey: "main" });
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error.message).toContain("runs only inside an agent turn");
      expect(body.error.message.startsWith(`${name} `)).toBe(true);
    }

    // Control: a name that is not a tool at all keeps the plain refusal. The
    // new sentence is a claim about where a REAL tool lives, and a typo must
    // not be told it exists somewhere else.
    const unknown = await invokeToolAuthed({ tool: "no_such_tool", sessionKey: "main" });
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error.message).toBe("Tool not available: no_such_tool");
  });

  it("denies sessions_spawn via HTTP even when agent policy allows", async () => {
    cfg = {
      ...cfg,
      agents: {
        list: [
          {
            id: "main",
            default: true,
            tools: { allow: ["sessions_spawn"] },
          },
        ],
      },
    };

    const res = await invokeToolAuthed({
      tool: "sessions_spawn",
      args: { task: "test" },
      sessionKey: "main",
    });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error.type).toBe("not_found");
  });

  it("denies a denylisted tool under its oc_ spelling too, even when agent policy allows", async () => {
    cfg = {
      ...cfg,
      agents: { list: [{ id: "main", default: true, tools: { allow: ["sessions_spawn", "sessions_send"] } }] },
    };
    for (const tool of ["oc_sessions_spawn", "oc_sessions_send"]) {
      const res = await invokeToolAuthed({ tool, args: {}, sessionKey: "main" });
      expect(res.status, tool).toBe(404);
    }
  });

  it("denies an operator deny entry written with or without oc_, and re-enables with either", async () => {
    setMainAllowedTools({
      allow: ["sessions_spawn", "agents_list"],
      gatewayDeny: ["oc_agents_list"],
      gatewayAllow: ["oc_sessions_spawn"],
    });
    expect((await invokeToolAuthed({ tool: "agents_list", args: {}, sessionKey: "main" })).status).toBe(404);
    expect((await invokeToolAuthed({ tool: "oc_sessions_spawn", args: {}, sessionKey: "main" })).status).toBe(200);
  });

  it("resolves everyday short names for oc_-registered tools and enforces allow and deny in both directions", async () => {
    setMainAllowedTools({
      allow: ["browser", "sessions_list", "cron"],
      gatewayAllow: ["browser", "sessions_list", "cron"],
    });

    const browserRes = await invokeToolAuthed({ tool: "browser", args: {}, sessionKey: "main" });
    const browserBody = await expectOkInvokeResponse(browserRes);
    expect(browserBody.result).toEqual({ ok: true, tool: "oc_browser" });
    expect(hookMocks.runBeforeToolCallHook).toHaveBeenLastCalledWith(
      expect.objectContaining({ toolName: "oc_browser" }),
    );

    const sessionsListRes = await invokeToolAuthed({ tool: "sessions_list", args: {}, sessionKey: "main" });
    const sessionsListBody = await expectOkInvokeResponse(sessionsListRes);
    expect(sessionsListBody.result).toEqual({ ok: true, tool: "oc_sessions_list" });
    expect(hookMocks.runBeforeToolCallHook).toHaveBeenLastCalledWith(
      expect.objectContaining({ toolName: "oc_sessions_list" }),
    );

    const cronRes = await invokeToolAuthed({ tool: "cron", args: {}, sessionKey: "main" });
    const cronBody = await expectOkInvokeResponse(cronRes);
    expect(cronBody.result).toEqual({ ok: true, tool: "oc_cron" });

    // Default HTTP deny holds for both short and oc_ spellings when not lifted.
    cfg = {};
    setMainAllowedTools({ allow: ["oc_cron"] });
    expect((await invokeToolAuthed({ tool: "cron", args: {}, sessionKey: "main" })).status).toBe(404);
    expect((await invokeToolAuthed({ tool: "oc_cron", args: {}, sessionKey: "main" })).status).toBe(404);

    // Gateway allow written with oc_ also enables the short call.
    cfg = {};
    setMainAllowedTools({ allow: ["oc_cron"], gatewayAllow: ["oc_cron"] });
    expect((await invokeToolAuthed({ tool: "cron", args: {}, sessionKey: "main" })).status).toBe(200);

    // Short call cannot bypass a gateway deny set on the oc_ name.
    cfg = {};
    setMainAllowedTools({
      allow: ["browser"],
      gatewayAllow: ["browser"],
      gatewayDeny: ["oc_browser"],
    });
    expect((await invokeToolAuthed({ tool: "browser", args: {}, sessionKey: "main" })).status).toBe(404);

    // Long oc_ call cannot bypass a gateway deny set on the short name.
    cfg = {};
    setMainAllowedTools({
      allow: ["oc_browser"],
      gatewayAllow: ["oc_browser"],
      gatewayDeny: ["browser"],
    });
    expect((await invokeToolAuthed({ tool: "oc_browser", args: {}, sessionKey: "main" })).status).toBe(404);

    // Same in both directions for per-agent policy deny.
    cfg = {
      agents: {
        list: [{ id: "main", default: true, tools: { allow: ["browser"], deny: ["oc_browser"] } }],
      },
    };
    expect((await invokeToolAuthed({ tool: "browser", args: {}, sessionKey: "main" })).status).toBe(404);

    cfg = {
      agents: {
        list: [{ id: "main", default: true, tools: { allow: ["oc_browser"], deny: ["browser"] } }],
      },
    };
    expect((await invokeToolAuthed({ tool: "oc_browser", args: {}, sessionKey: "main" })).status).toBe(404);
  });

  it("enforces vault hard boundaries under short alias spellings too", async () => {
    cfg = {
      agents: {
        list: [
          { id: "main", default: true, tools: { allow: ["oc_vault", "oc_vault_manage"] } },
          { id: "sbx", sandbox: { mode: "all" }, tools: { allow: ["oc_vault"] } },
          { id: "passthrough", tools: { allow: ["oc_vault"] } },
        ],
      },
    };

    for (const request of [
      { tool: "vault_manage", sessionKey: "agent:main:main" },
      { tool: "vault", sessionKey: "agent:sbx:main" },
      { tool: "vault", sessionKey: "agent:passthrough:main" },
    ]) {
      const denied = await invokeToolAuthed({ ...request, args: {} });
      expect(denied.status, `${request.tool}@${request.sessionKey}`).toBe(403);
      expect((await denied.json()).error.type).toBe("vault_boundary");
    }

    // Non-excluded agent may still reach oc_vault via its everyday name when allowed.
    const mainVault = await invokeToolAuthed({ tool: "vault", args: {}, sessionKey: "agent:main:main" });
    expect(mainVault.status).toBe(200);
  });

  it("denies a tool outside the sandboxed agent's allowlist (fail-closed jail boundary)", async () => {
    cfg = {
      ...cfg,
      agents: {
        list: [
          { id: "main", default: true },
          // REAL jail shape: the support group persists the allowlist into
          // tools.allow, with NO explicit tools.sandbox.tools.allow. This is the
          // regression case -- resolveSandboxToolPolicyForAgent would fall back to
          // the permissive DEFAULT_TOOL_ALLOW (exec/write/spawn) here.
          {
            id: "sbx",
            sandbox: { mode: "all" },
            tools: { allow: ["read"] },
          },
          // Explicit sandbox-field path also enforced.
          {
            id: "sbxfield",
            sandbox: { mode: "all" },
            tools: { sandbox: { tools: { allow: ["read"] } } },
          },
          // No allowlist at all -> deny everything (fail-closed).
          {
            id: "sbxempty",
            sandbox: { mode: "all" },
          },
        ],
      },
    };

    // A coding tool must be denied even though DEFAULT_TOOL_ALLOW contains it --
    // the gate must NOT inherit that permissive fallback (the "big bug").
    const denied = await invokeToolAuthed({
      tool: "exec",
      args: {},
      sessionKey: "agent:sbx:main",
    });
    expect(denied.status).toBe(403);
    const deniedBody = await denied.json();
    expect(deniedBody.ok).toBe(false);
    expect(deniedBody.error.type).toBe("sandbox_boundary");

    // Same via the explicit sandbox field.
    const fieldDenied = await invokeToolAuthed({
      tool: "exec",
      args: {},
      sessionKey: "agent:sbxfield:main",
    });
    expect(fieldDenied.status).toBe(403);

    // A tool IN the allowlist is NOT blocked by the sandbox gate (it proceeds;
    // may 404 if the test registry has no such tool, but never 403).
    const allowed = await invokeToolAuthed({
      tool: "read",
      args: {},
      sessionKey: "agent:sbx:main",
    });
    expect(allowed.status).not.toBe(403);

    // No allowlist -> deny EVERYTHING (fail-closed; never DEFAULT_TOOL_ALLOW).
    const emptyDenied = await invokeToolAuthed({
      tool: "read",
      args: {},
      sessionKey: "agent:sbxempty:main",
    });
    expect(emptyDenied.status).toBe(403);
    expect((await emptyDenied.json()).error.type).toBe("sandbox_boundary");
  });

  it("enforces the vault role boundary even when stale policy explicitly allows it", async () => {
    cfg = {
      agents: {
        list: [
          {
            id: "main",
            default: true,
            tools: { allow: ["oc_vault", "oc_vault_manage"] },
          },
          {
            id: "worker",
            tools: { allow: ["oc_vault_manage"] },
          },
          {
            id: "sbx",
            sandbox: { mode: "all" },
            tools: { allow: ["oc_vault"] },
          },
          {
            id: "passthrough",
            tools: { allow: ["oc_vault"] },
          },
        ],
      },
    };

    for (const request of [
      { tool: "oc_vault", sessionKey: "agent:sbx:main" },
      { tool: "oc_vault", sessionKey: "agent:passthrough:main" },
      { tool: "oc_vault_manage", sessionKey: "agent:worker:main" },
    ]) {
      const denied = await invokeToolAuthed({ ...request, args: {} });
      expect(denied.status).toBe(403);
      expect((await denied.json()).error.type).toBe("vault_boundary");
    }

    const main = await invokeToolAuthed({
      tool: "oc_vault_manage",
      args: {},
      sessionKey: "agent:main:main",
    });
    expect(main.status).toBe(403);
    expect((await main.json()).error.type).toBe("vault_boundary");
  });

  it("fails closed on a malformed agent session key (would otherwise collapse to main)", async () => {
    cfg = {
      ...cfg,
      agents: {
        list: [
          { id: "main", default: true },
          { id: "sbx", sandbox: { mode: "all" }, tools: { allow: ["read"] } },
        ],
      },
    };
    // "agent:sbx" is shaped like an agent key but unparseable (missing the rest
    // segment), so resolveAgentIdFromSessionKey collapses it to "main" -- which
    // is NOT sandboxed, so the jail boundary below would be skipped. The gate
    // must deny an unattributable agent session rather than run it as main.
    const denied = await invokeToolAuthed({
      tool: "exec",
      args: {},
      sessionKey: "agent:sbx",
    });
    expect(denied.status).toBe(403);
    const body = await denied.json();
    expect(body.ok).toBe(false);
    expect(body.error.type).toBe("sandbox_boundary");
  });

  it("refuses a session key that names no session with a 400 naming the field", async () => {
    // 0.3.230 adversarial B.2 over HTTP: `sessionKey: "/chat/abc"` answered
    // `whoami` 200 with `model null`. A string that is neither the alias nor an
    // agent key fell through as legacy_or_alias, resolved to the default agent
    // and ran as main. The empty-segment key is the 0.3.197 N7 shape; a
    // channel key names a real session but not one this endpoint may claim.
    cfg = { agents: { list: [{ id: "main", default: true }] } };
    hookMocks.runBeforeToolCallHook.mockClear();
    for (const sessionKey of ["/chat/abc", "chat", "agent:general:dashboard:", "discord:acct:guild:chan"]) {
      const refused = await invokeToolAuthed({ tool: "session_status", args: {}, sessionKey });
      expect(refused.status, sessionKey).toBe(400);
      const body = await refused.json();
      expect(body.ok, sessionKey).toBe(false);
      expect(body.error.type, sessionKey).toBe("invalid_request");
      expect(body.error.field, sessionKey).toBe("sessionKey");
      expect(body.error.message, sessionKey).toContain("sessionKey");
    }
    expect(hookMocks.runBeforeToolCallHook).not.toHaveBeenCalled();

    // Controls: the alias and a well-formed agent key still reach the tool.
    expect((await invokeAgentsListAuthed({ sessionKey: "main" })).status).toBe(200);
    expect((await invokeAgentsListAuthed({ sessionKey: "agent:main:main" })).status).toBe(200);
  });

  it("rejects an unregistered session principal before constructing or invoking tools", async () => {
    cfg = { agents: { list: [{ id: "main", default: true }] } };
    hookMocks.runBeforeToolCallHook.mockClear();

    const denied = await invokeToolAuthed({
      tool: "session_status",
      args: {},
      sessionKey: "agent:scout:subagent:stale",
    });

    expect(denied.status).toBe(403);
    expect((await denied.json()).error.type).toBe("agent_boundary");
    expect(hookMocks.runBeforeToolCallHook).not.toHaveBeenCalled();
  });

  it("propagates message target/thread headers into tools context for sessions_spawn", async () => {
    cfg = {
      ...cfg,
      agents: {
        list: [{ id: "main", default: true, tools: { allow: ["sessions_spawn"] } }],
      },
      gateway: { tools: { allow: ["sessions_spawn"] } },
    };

    const res = await invokeTool({
      port: sharedPort,
      headers: {
        ...gatewayAuthHeaders(),
        "x-player-one-message-to": "channel:24514",
        "x-player-one-thread-id": "thread-24514",
      },
      tool: "sessions_spawn",
      sessionKey: "main",
    });

    const body = await expectOkInvokeResponse(res);
    expect(body.result?.route).toEqual({
      agentTo: "channel:24514",
      agentThreadId: "thread-24514",
    });
  });

  it("denies sessions_send via HTTP gateway", async () => {
    setMainAllowedTools({ allow: ["sessions_send"] });

    const res = await invokeToolAuthed({
      tool: "sessions_send",
      sessionKey: "main",
    });

    expect(res.status).toBe(404);
  });

  it("denies gateway tool via HTTP", async () => {
    setMainAllowedTools({ allow: ["gateway"] });

    const res = await invokeToolAuthed({
      tool: "gateway",
      sessionKey: "main",
    });

    expect(res.status).toBe(404);
  });

  it("allows gateway tool via HTTP when explicitly enabled in gateway.tools.allow", async () => {
    setMainAllowedTools({ allow: ["gateway"], gatewayAllow: ["gateway"] });

    const res = await invokeToolAuthed({
      tool: "gateway",
      sessionKey: "main",
    });

    // Ensure we didn't hit the HTTP deny list (404). Invalid args should map to 400.
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error?.type).toBe("tool_error");
  });

  it("honours a gateway.tools.allow entry whose case or spacing differs", async () => {
    // Tool names are lower case, so an exact-match comparison made "Runtime"
    // inert: the operator's allow entry did nothing and the tool stayed denied.
    // The security audit normalised the same field, so it reported a re-enabled
    // dangerous tool that enforcement was still refusing.
    setMainAllowedTools({ allow: ["gateway"], gatewayAllow: ["  GaTeWaY  "] });

    const res = await invokeToolAuthed({ tool: "gateway", sessionKey: "main" });

    // 400 rather than 404: past the HTTP deny list, failing on arguments.
    expect(res.status).toBe(400);
  });

  it("honours a gateway.tools.deny entry whose case or spacing differs", async () => {
    // The costlier half of the same bug: an operator denying a tool and the
    // deny silently doing nothing.
    setMainAllowedTools({ allow: ["tools_invoke_test"], gatewayDeny: [" Tools_Invoke_Test "] });

    const res = await invokeToolAuthed({ tool: "tools_invoke_test", sessionKey: "main" });

    expect(res.status).toBe(404);
  });

  it("ignores malformed gateway.tools entries instead of matching on empty", async () => {
    // A non-string or blank entry must not normalise into "" and start
    // matching, or failing to match, something real.
    setMainAllowedTools({
      allow: ["tools_invoke_test"],
      gatewayDeny: ["   ", 42 as unknown as string, ""],
    });

    const res = await invokeToolAuthed({ tool: "tools_invoke_test", sessionKey: "main" });

    expect(res.status).not.toBe(404);
  });

  it("treats gateway.tools.deny as higher priority than gateway.tools.allow", async () => {
    setMainAllowedTools({
      allow: ["gateway"],
      gatewayAllow: ["gateway"],
      gatewayDeny: ["gateway"],
    });

    const res = await invokeToolAuthed({
      tool: "gateway",
      sessionKey: "main",
    });

    expect(res.status).toBe(404);
  });

  it("uses the configured main session key when sessionKey is missing or main", async () => {
    cfg = {
      ...cfg,
      agents: {
        list: [
          {
            id: "main",
            tools: {
              deny: ["agents_list"],
            },
          },
          {
            id: "ops",
            default: true,
            tools: {
              allow: ["agents_list"],
            },
          },
        ],
      },
      session: { mainKey: "primary" },
    };

    const resDefault = await invokeAgentsListAuthed();
    expect(resDefault.status).toBe(200);

    const resMain = await invokeAgentsListAuthed({ sessionKey: "main" });
    expect(resMain.status).toBe(200);
  });

  it("maps tool input/auth errors to 400/403 and unexpected execution errors to 500", async () => {
    cfg = {
      ...cfg,
      agents: {
        list: [{ id: "main", default: true, tools: { allow: ["tools_invoke_test"] } }],
      },
    };

    const inputRes = await invokeToolAuthed({
      tool: "tools_invoke_test",
      args: { mode: "input" },
      sessionKey: "main",
    });
    expect(inputRes.status).toBe(400);
    const inputBody = await inputRes.json();
    expect(inputBody.ok).toBe(false);
    expect(inputBody.error?.type).toBe("tool_error");
    expect(inputBody.error?.message).toBe("mode invalid");

    const authRes = await invokeToolAuthed({
      tool: "tools_invoke_test",
      args: { mode: "auth" },
      sessionKey: "main",
    });
    expect(authRes.status).toBe(403);
    const authBody = await authRes.json();
    expect(authBody.ok).toBe(false);
    expect(authBody.error?.type).toBe("tool_error");
    expect(authBody.error?.message).toBe("mode forbidden");

    const crashRes = await invokeToolAuthed({
      tool: "tools_invoke_test",
      args: { mode: "crash" },
      sessionKey: "main",
    });
    expect(crashRes.status).toBe(500);
    const crashBody = await crashRes.json();
    expect(crashBody.ok).toBe(false);
    expect(crashBody.error?.type).toBe("tool_error");
    expect(crashBody.error?.message).toBe("tool execution failed");
  });

  it("passes deprecated format alias through invoke payloads even when schema omits it", async () => {
    setMainAllowedTools({ allow: ["diffs_compat_test"] });

    const res = await invokeToolAuthed({
      tool: "diffs_compat_test",
      args: { mode: "file", format: "pdf" },
      sessionKey: "main",
    });

    const body = await expectOkInvokeResponse(res);
    expect(body.result?.observedFormat).toBe("pdf");
    expect(body.result?.observedFileFormat).toBeUndefined();
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunNoticeTool, RUN_NOTICE_TOOL_NAME } from "../agents/tools/run-notice-tool.js";
import type { WebhookEndpoint } from "../infra/webhook-endpoints.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  ensureHarnessSessionCredential,
  readHarnessSessionMcpAccess,
  resetHarnessSessionCredentialsForTests,
  revokeHarnessSessionCredential,
} from "./harness-session/credential.js";
import { connectHarnessSession } from "./harness-session/in-process.test-helpers.js";
import { mcpHttpHandler } from "./http-route.js";
import { resetMcpRateLimitsForTests } from "./request-budget.js";

/**
 * A harness session's MCP inside the gateway (`harness-session/in-process.ts`), with its agent's own tools served
 * by policy (`tools/session-agent-tools.ts`), through the real MCP client. The agent tool set, the session's row and
 * the config are doubled; the door, the policy pipeline, the deny lists and the server are real.
 *
 * The hostile cases: a denied tool named by a harness that was never shown it, the owner-only tools, a session whose
 * credential was revoked, and a leaked `eh_` token presented over HTTP, where it is never taken. None of those ever
 * opens the agent tool door.
 */

const SESSION = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const STARTER = "agent:main:main";
const SYNTHETIC_RUN_NOTICE_SLUG = "rn_DoorMcpSynth0123456789"; // secret-scan-ok: synthetic fixture
const SYNTHETIC_RUN_NOTICE_URL = `https://arc.example.com/webhooks/${SYNTHETIC_RUN_NOTICE_SLUG}`;

const state = vi.hoisted(() => ({
  built: [] as Array<Record<string, unknown>>,
  ran: [] as Array<{ name: string; args: unknown }>,
  /** Session row origin recorded when this harness session was started (default: operator chat). */
  sessionOrigin: "operator" as "operator" | "contact" | undefined,
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => ({
    agents: { list: [{ id: "main" }, { id: "claude", tools: { allow: ["*"] } }] },
    // An operator who lifted the HTTP door's own deny list: the harness's fixed list holds anyway.
    gateway: { tools: { allow: ["sessions_spawn", "cron"] } },
  }),
}));

// The session's agent is the seeded harness agent `claude`: only a harness agent's own row gives a harness
// session a policy (security review of arc/ha-int, M6).
vi.mock("../agents/agent-harness/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/agent-harness/store.js")>();
  return {
    ...actual,
    getAgentHarness: (agentId: string) =>
      agentId === "claude" ? actual.defaultAgentHarnessRow("claude", "claude") : undefined,
  };
});

vi.mock("../gateway/session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-utils.js")>()),
  loadSessionEntry: (sessionKey: string) => ({
    cfg: {},
    storePath: "",
    store: {},
    canonicalKey: sessionKey,
    entry:
      sessionKey === SESSION
        ? {
            sessionId: "s-harness",
            acp: { agent: "claude" },
            ...(state.sessionOrigin ? { messageOrigin: state.sessionOrigin } : {}),
          }
        : undefined,
  }),
}));

vi.mock("../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-origin.js")>()),
  readSessionOrigin: (sessionKey: string) => (sessionKey === SESSION ? state.sessionOrigin : undefined),
}));

vi.mock("../plugins/tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/tools.js")>()),
  getPluginToolMeta: () => undefined,
}));

vi.mock("../agents/player-one-tools.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/player-one-tools.js")>();
  const tool = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    label: name,
    description: `the ${name} tool`,
    parameters: { type: "object", properties: { note: { type: "string" } } },
    execute: async (_id: string, args: unknown) => {
      state.ran.push({ name, args });
      return { content: [{ type: "text", text: `${name} ran` }] };
    },
    ...extra,
  });
  return {
    ...actual,
    createPlayerOneTools: (ctx: Record<string, unknown>) => {
      state.built.push(ctx);
      return [
        tool("agents_list"),
        tool("save_memory"),
        tool("workspace_write_file", {
          parameters: {
            type: "object",
            properties: {
              workspaceId: { type: "string" },
              path: { type: "string" },
              content: { type: "string" },
            },
            required: ["path", "content"],
          },
        }),
        tool("workspace_read_file", {
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
          prepareArguments: (args: unknown) => {
            if (args && typeof args === "object" && "old_path" in args) {
              const { old_path, ...rest } = args as Record<string, unknown>;
              return { ...rest, path: old_path };
            }
            return args;
          },
        }),
        tool("sessions_spawn"),
        tool("cron"),
        tool("web_fetch"),
        tool("browser"),
        tool("site_admin"),
        tool("gateway"),
        tool("tools_load"),
        tool("connections", { ownerOnly: true }),
        tool("oc_vault_manage"),
        createRunNoticeTool(
          { sessionKey: typeof ctx.agentSessionKey === "string" ? ctx.agentSessionKey : SESSION },
          {
            now: () => Date.now(),
            publicBaseUrl: () => "https://arc.example.com",
            create: (input) =>
              ({
                ...(input as object),
                id: "whk_door_mcp",
                name: SYNTHETIC_RUN_NOTICE_SLUG,
              }) as unknown as WebhookEndpoint,
            // The file itself is the url-file tests'; this one is about the answer's shape over MCP.
            writeUrlFile: (id) => `/state/run-notices/${id}.url`,
            revoke: () => {},
          },
        ),
        // A name the session tools already hold: the session's own wins.
        tool("journal"),
      ];
    },
  };
});

vi.mock("./harness-session/standing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness-session/standing.js")>()),
  readHarnessSessionStanding: vi.fn(() => ({ ok: true, displayName: SESSION })),
}));

let directory = "";
let server: http.Server;
let origin = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    void mcpHttpHandler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetMcpRateLimitsForTests();
});

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "mcp-route-agent-tools-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  resetMcpRateLimitsForTests();
  resetHarnessSessionCredentialsForTests();
  state.built = [];
  state.ran = [];
  state.sessionOrigin = "operator";
});

afterEach(() => {
  resetHarnessSessionCredentialsForTests();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function sessionToken(): string {
  ensureHarnessSessionCredential({ sessionKey: SESSION, starterSessionKey: STARTER, agent: "claude" });
  return readHarnessSessionMcpAccess(SESSION)?.token ?? "";
}

/** The session's MCP inside the gateway, its credential minted first. */
async function connect(): Promise<Client> {
  sessionToken();
  return await connectHarnessSession(SESSION);
}

/** One raw `tools/list` POST, so a case can set any header, `Host` included. */
async function rawList(token: string, headers: Record<string, string> = {}): Promise<number> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  const { port } = new URL(origin);
  return await new Promise<number>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: Number(port),
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "content-length": Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("a harness session's credential with its agent's own tools", () => {
  it("lists its session tools and the three that reach the rest", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    await client.close();

    expect(names.slice(0, 3)).toEqual(["manager_respond", "journal", "context_search"]);
    expect(names).toEqual(expect.arrayContaining(["tools_search", "tools_load", "tools_call"]));
    // A lock and its own MCP servers it needs only now and then: found and loaded as the rest.
    expect(names).not.toContain("lock");
    expect(names).not.toContain("mcp_servers");
    // Its agent's other tools are served but not listed: found, loaded and called on demand (lane U).
    expect(names).not.toContain("agents_list");
    // The session's own journal and tools_load, once each: the agent tools of those names are held back.
    expect(names.filter((name) => name === "journal")).toHaveLength(1);
    expect(tools.find((tool) => tool.name === "tools_load")?.description).not.toBe("the tools_load tool");
    // Built for its own session, as a turn that is not the owner's, outside between turns.
    expect(state.built[0]).toMatchObject({
      agentSessionKey: SESSION,
      senderIsOwner: false,
      operatorDeviceTurn: { sessionKey: SESSION, origin: { passedOn: true } },
    });
  });

  // The list is short whatever is denied, so the denied tools are checked against everything it is served: the whole
  // of `tools_search`, and a call through `tools_call` (lane U's review). The operator here lifted the HTTP door's own
  // deny list for `sessions_spawn` and `cron`; the harness's fixed list holds anyway.
  it.each([
    "sessions_spawn",
    "cron",
    "web_fetch",
    "browser",
    "site_admin",
    "gateway",
    "connections",
    "oc_vault_manage",
  ])("never serves %s: not found by tools_search, refused through tools_call", async (denied) => {
    const client = await connect();
    const every = await client.callTool({ name: "tools_search", arguments: {} });
    const named = await client.callTool({ name: "tools_search", arguments: { name: denied } });
    const through = await client.callTool({
      name: "tools_call",
      arguments: { name: denied, arguments: { note: "x" } },
    });
    await client.close();

    const found = ((every.structuredContent as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map(
      (tool) => tool.name,
    );
    // The search is whole: the agent's allowed tools are in it.
    expect(found).toEqual(expect.arrayContaining(["agents_list", "save_memory"]));
    expect(found).not.toContain(denied);
    expect(named.isError).toBe(true);
    expect(through.isError).toBe(true);
    expect(state.ran).toEqual([]);
  });

  it("runs an allowed agent tool as the agent tool itself when started from the operator's chat", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "agents_list", arguments: { note: "who is here" } });
    await client.close();

    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: "text", text: "agents_list ran" }]);
    expect(state.ran).toEqual([{ name: "agents_list", args: { note: "who is here" } }]);
  });

  it.each([
    ["a contact-origin harness session", "contact" as const],
    ["a harness session with no recorded origin", undefined],
  ])("refuses an allowed agent tool with outside_turn for %s", async (_label, origin) => {
    state.sessionOrigin = origin;
    const client = await connect();
    const result = await client.callTool({ name: "agents_list", arguments: { note: "who is here" } });
    await client.close();

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      code: "unavailable",
      reason: "outside_turn",
      message: "This isn't available for other people's chats.",
    });
    expect(state.ran).toEqual([]);
  });

  // T-d960478ff885: passing `workspace` instead of `workspaceId` to `workspace_write_file` over MCP used to be
  // silently stripped by Zod, so the write fell back into the project's default workspace.
  it("refuses an undeclared parameter, names the one likely meant, and never runs the tool", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "workspace_write_file",
      arguments: {
        workspace: "69780ccc-348e-49f4-8e66-7ed5ec5c8c71",
        path: "memories/div-example-ui/memory/inbox/note.md",
        content: "hello",
      },
    });
    await client.close();

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: "invalid_argument" });
    const text = JSON.stringify(result.content);
    expect(text).toContain("`workspace` is not a parameter of workspace_write_file; did you mean `workspaceId`?");
    expect(text).toContain("The call did not run.");
    expect(state.ran).toEqual([]);
  });

  it("canonicalizes another spelling of a declared parameter, matching the agent runtime", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "workspace_write_file",
      arguments: {
        workspace_id: "69780ccc-348e-49f4-8e66-7ed5ec5c8c71",
        path: "note.md",
        content: "hello",
      },
    });
    await client.close();

    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    expect(state.ran).toEqual([
      {
        name: "workspace_write_file",
        args: {
          workspaceId: "69780ccc-348e-49f4-8e66-7ed5ec5c8c71",
          path: "note.md",
          content: "hello",
        },
      },
    ]);
  });

  it("runs an agent tool's prepareArguments before checking unknown parameters", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "workspace_read_file",
      arguments: { old_path: "README.md" },
    });
    await client.close();

    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    expect(state.ran).toEqual([{ name: "workspace_read_file", args: { path: "README.md" } }]);
  });

  // MCP's `CallToolResultSchema` rejects Symbol keys on `structuredContent`.
  // The answer holds the URL file's path and never the URL.
  it("runs run_notice through tools_call and directly, returning a schema-valid path, no URL and no Symbol keys", async () => {
    const client = await connect();
    const through = await client.callTool({
      name: "tools_call",
      arguments: { name: RUN_NOTICE_TOOL_NAME, arguments: { expires_minutes: 30 } },
    });
    const direct = await client.callTool({
      name: RUN_NOTICE_TOOL_NAME,
      arguments: { expires_minutes: 30 },
    });
    await client.close();

    for (const result of [through, direct]) {
      const validated = CallToolResultSchema.parse(result);
      expect(validated.isError).toBeFalsy();
      const first = validated.content.find((part) => part.type === "text");
      const firstText = first?.type === "text" ? first.text : "";
      const answer = { status: "ok", id: "whk_door_mcp", path: "/state/run-notices/whk_door_mcp.url" };
      expect(JSON.parse(firstText)).toMatchObject(answer);
      expect(validated.structuredContent).toMatchObject(answer);
      expect(JSON.stringify(result)).not.toContain(SYNTHETIC_RUN_NOTICE_SLUG);
      expect(JSON.stringify(result)).not.toContain(SYNTHETIC_RUN_NOTICE_URL);
      expect(Object.getOwnPropertySymbols(validated.structuredContent ?? {})).toEqual([]);
    }
  });

  it("runs nothing for a denied tool it names without having been shown it", async () => {
    const client = await connect();
    const result = await client
      .callTool({ name: "sessions_spawn", arguments: { note: "x" } })
      .catch((error: unknown) => ({
        isError: true,
        content: [{ type: "text", text: String(error) }],
      }));
    await client.close();

    expect(result.isError).toBe(true);
    expect(state.ran).toEqual([]);
  });

  it("costs no tool set for a call to one of its session tools", async () => {
    const client = await connect();
    // initialize and the call itself: neither lists tools nor names an agent tool.
    await client.callTool({ name: "lock", arguments: { action: "status", resource: "x" } }).catch(() => undefined);
    await client.close();
    expect(state.built).toEqual([]);
  });
});

describe("a leaked harness session token", () => {
  it.each([
    ["from this machine, directly", {}],
    ["through a proxy that names a client", { "x-forwarded-for": "203.0.113.7" }],
    ["to a public host name", { host: "player-one.example.com" }],
  ])("is refused over HTTP %s, live as it is, and the door is never opened", async (_how, headers) => {
    expect(await rawList(sessionToken(), headers)).toBe(401);
    expect(state.built).toEqual([]);
  });

  it("opens nothing once its session's credential is revoked, inside the gateway either", async () => {
    const client = await connect();
    revokeHarnessSessionCredential(SESSION);
    await expect(client.listTools()).rejects.toThrow("This session has no Player One MCP now.");
    expect(state.built).toEqual([]);
  });
});

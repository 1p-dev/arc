import type { IncomingMessage, ServerResponse } from "node:http";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { getContact } from "../flowdown/runtime/contacts.js";
import type { ApiKeyRecord } from "../gateway/api-keys-store.js";
import { dispatchGatewayMethodAs } from "../gateway/server-plugins.js";
import { VERSION } from "../version.js";
import { buildApiKeyCaller, toolsForScopes } from "./caller.js";
import type { HarnessSessionPrincipal } from "./harness-session/credential.js";
import { readHarnessSkill } from "./harness-skill.js";
import { harnessSessionInstructions, mcpServerInstructions } from "./instructions.js";
import { calledToolNames, listsTools } from "./json-rpc-body.js";
import { harnessSessionActor, type McpSessionActor } from "./session-actor.js";
import type { McpConnection, McpSessionToolDefinition } from "./tool-definition.js";
import { runMcpSessionTool, runMcpTool } from "./tool-runner.js";
import { MCP_TOOLS } from "./tools/index.js";
import { buildSessionAgentTools } from "./tools/session-agent-tools.js";
import { SESSION_MCP_SERVERS_TOOL } from "./tools/session-mcp-servers.js";
import { MCP_SESSION_TOOLS } from "./tools/session-tools.js";

/**
 * The harness contact's short handle, read from the contacts directory only
 * when a tool asks (`setup`), so an ordinary request costs no contacts read
 * and no key needs a contacts RPC. A merged contact answers the contact it
 * went into.
 */
function readContactHandle(contactId: string): string | null {
  return getContact(contactId)?.handle || null;
}

/**
 * The MCP half of `/mcp`, loaded on the first request rather than at boot
 * (`http-route.ts` has already refused anything unauthenticated, oversized or
 * over budget).
 *
 * Stateless: a new server and transport per request, no session id, a plain
 * JSON answer, nothing kept between calls (private-repo/1p/plans/easy-mcp/PLAN.md,
 * "Endpoint"). The server registers only the tools the caller may use, so
 * `tools/list` shows exactly those and a call to any other tool is answered
 * "not found" by the SDK itself: a key gets the tools its scopes open, each
 * one or two in-process RPCs made as the harness (`dispatchGatewayMethodAs`);
 * a harness session's credential gets the session tools
 * and its agent's own tools by its policy (`tools/session-agent-tools.ts`),
 * built only for a request that lists the tools or calls one of them, so a
 * `manager_respond` call costs no tool set.
 */
export async function serveMcpRequest(params: {
  req: IncomingMessage;
  res: ServerResponse;
  body: unknown;
  key: ApiKeyRecord;
  /** The origin the harness reached this instance at (`http-route.ts`). */
  origin: string | null;
}): Promise<void> {
  const { req, res, body, key, origin } = params;
  const server = buildKeyServer(key, origin);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

/**
 * One JSON-RPC message of a harness session Arc runs, answered inside the gateway
 * (`harness-session/in-process.ts` has refused anything without a live credential, oversized or over budget): the
 * same stateless server a key gets over HTTP, joined to the caller by an in-memory pair instead of a socket. Answers
 * the server's response to a request, or nothing for a notification. Notifications the server sends while it works
 * are dropped, as the HTTP door's plain JSON answer drops them.
 */
export async function serveHarnessSessionMessage(params: {
  session: HarnessSessionPrincipal;
  message: JSONRPCMessage;
  signal?: AbortSignal;
}): Promise<JSONRPCMessage | undefined> {
  const { message } = params;
  const server = buildHarnessSessionServer(harnessSessionActor(params.session), message);
  const [caller, served] = InMemoryTransport.createLinkedPair();
  const id = "id" in message ? message.id : undefined;
  const answered = new Promise<JSONRPCMessage | undefined>((resolve) => {
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the SDK's Transport has handler slots, not events.
    caller.onmessage = (reply) => {
      if (id !== undefined && "id" in reply && reply.id === id && ("result" in reply || "error" in reply)) {
        resolve(reply);
      }
    };
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the SDK's Transport has handler slots, not events.
    caller.onclose = () => resolve(undefined);
    params.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
  });
  try {
    await server.connect(served);
    await caller.start();
    await caller.send(message);
    return id === undefined ? undefined : await answered;
  } finally {
    await caller.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

function buildKeyServer(key: ApiKeyRecord, origin: string | null): McpServer {
  const caller = buildApiKeyCaller(key, MCP_TOOLS);
  if (!caller) {
    // The route admits harness keys only (`isHarnessKey`), so this is a bug.
    throw new Error(`key ${key.id} reached the MCP server without a harness caller`);
  }
  const connection: McpConnection = {
    origin,
    contactHandle: async () => readContactHandle(caller.contactId),
  };
  const server = new McpServer(
    { name: "player-one", version: VERSION },
    { instructions: mcpServerInstructions(readHarnessSkill().version) },
  );
  for (const tool of toolsForScopes(MCP_TOOLS, caller.scopes)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      async (args: Record<string, unknown>) =>
        await runMcpTool({ tool, caller, args, dispatch: dispatchGatewayMethodAs, connection }),
    );
  }
  return server;
}

/** The session tools a harness session's credential has beside the five shared session tools: its own MCP servers. */
const HARNESS_SESSION_ONLY_TOOLS: readonly McpSessionToolDefinition[] = [SESSION_MCP_SERVERS_TOOL];

const SESSION_TOOL_NAMES: ReadonlySet<string> = new Set(
  [...MCP_SESSION_TOOLS, ...HARNESS_SESSION_ONLY_TOOLS].map((tool) => tool.name),
);

/** A harness session's server: its session tools, and its agent's own when the request needs them. */
function buildHarnessSessionServer(actor: McpSessionActor, body: unknown): McpServer {
  const needsAgentTools = listsTools(body) || calledToolNames(body).some((name) => !SESSION_TOOL_NAMES.has(name));
  const agentTools = needsAgentTools ? buildSessionAgentTools(actor, SESSION_TOOL_NAMES) : [];
  return buildSessionToolsServer(actor, harnessSessionInstructions(), [...HARNESS_SESSION_ONLY_TOOLS, ...agentTools]);
}

/** The session tools, and any agent tools served beside them, for a harness session's credential. */
function buildSessionToolsServer(
  actor: McpSessionActor,
  instructions: string,
  agentTools: readonly McpSessionToolDefinition[] = [],
): McpServer {
  const server = new McpServer({ name: "player-one", version: VERSION }, { instructions });
  for (const tool of [...MCP_SESSION_TOOLS, ...agentTools]) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      async (args: Record<string, unknown>) => await runMcpSessionTool({ tool, actor, args }),
    );
  }
  return server;
}

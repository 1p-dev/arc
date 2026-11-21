import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getContact } from "../flowdown/runtime/contacts.js";
import type { ApiKeyRecord } from "../gateway/api-keys-store.js";
import { dispatchGatewayMethodAs } from "../gateway/server-plugins.js";
import { VERSION } from "../version.js";
import { buildApiKeyCaller, type McpPrincipal, toolsForScopes } from "./caller.js";
import { readHarnessSkill } from "./harness-skill.js";
import { harnessSessionInstructions, mcpServerInstructions, seatInstructions } from "./instructions.js";
import { calledToolNames, listsTools } from "./json-rpc-body.js";
import { seatActor } from "./seat-actor.js";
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
 * a machine seat's key gets the session tools and nothing else
 * (`session-actor.ts`); a harness session's credential gets the session tools
 * and its agent's own tools by its policy (`tools/session-agent-tools.ts`),
 * built only for a request that lists the tools or calls one of them, so a
 * `manager_respond` call costs no tool set.
 */
export async function serveMcpRequest(params: {
  req: IncomingMessage;
  res: ServerResponse;
  body: unknown;
  principal: McpPrincipal;
  /** The origin the harness reached this instance at (`http-route.ts`). */
  origin: string | null;
}): Promise<void> {
  const { req, res, body, principal, origin } = params;
  const server =
    principal.kind === "key"
      ? buildKeyServer(principal.key, origin)
      : principal.kind === "seat"
        ? buildSessionToolsServer(seatActor(principal.seat), seatInstructions())
        : buildHarnessSessionServer(harnessSessionActor(principal.session), body);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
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

/** The session tools a harness session's credential has beside the five every session tool caller has: its own MCP servers. */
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

/** The session tools, and any agent tools served beside them, for a harness session's credential or a machine seat's key. */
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

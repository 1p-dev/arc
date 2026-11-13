import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getContact } from "../flowdown/runtime/contacts.js";
import type { ApiKeyRecord } from "../gateway/api-keys-store.js";
import { dispatchGatewayMethodAs } from "../gateway/server-plugins.js";
import { VERSION } from "../version.js";
import { buildApiKeyCaller, type McpPrincipal, toolsForScopes } from "./caller.js";
import type { HarnessSessionPrincipal } from "./harness-session/credential.js";
import { readHarnessSkill } from "./harness-skill.js";
import { harnessSessionInstructions, mcpServerInstructions } from "./instructions.js";
import type { McpConnection } from "./tool-definition.js";
import { runMcpSessionTool, runMcpTool } from "./tool-runner.js";
import { MCP_TOOLS } from "./tools/index.js";
import { MCP_SESSION_TOOLS } from "./tools/manager-respond.js";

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
 * a harness session's credential gets the session tools and nothing else.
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
    principal.kind === "key" ? buildKeyServer(principal.key, origin) : buildHarnessSessionServer(principal.session);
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

function buildHarnessSessionServer(session: HarnessSessionPrincipal): McpServer {
  const server = new McpServer(
    { name: "player-one", version: VERSION },
    { instructions: harnessSessionInstructions() },
  );
  for (const tool of MCP_SESSION_TOOLS) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      async (args: Record<string, unknown>) => await runMcpSessionTool({ tool, session, args }),
    );
  }
  return server;
}

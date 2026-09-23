import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { ApiKeyRecord } from "../gateway/api-keys-store.js";
import { dispatchGatewayMethodAs } from "../gateway/server-plugins.js";
import { VERSION } from "../version.js";
import { buildApiKeyCaller, toolsForScopes } from "./caller.js";
import { readHarnessSkill } from "./harness-skill.js";
import { mcpServerInstructions } from "./instructions.js";
import type { McpConnection } from "./tool-definition.js";
import { runMcpTool } from "./tool-runner.js";
import { MCP_TOOLS } from "./tools/index.js";

/**
 * The harness contact's short handle, read from the contacts directory only
 * when a tool asks (`setup`), so an ordinary request costs no contacts read
 * and no key needs a contacts RPC. A merged contact answers the contact it
 * went into.
 */
async function readContactHandle(contactId: string): Promise<string | null> {
  const { getContact } = await import("../flowdown/runtime/contacts.js");
  return getContact(contactId)?.handle || null;
}

/**
 * The MCP half of `/mcp`, loaded on the first request rather than at boot
 * (`http-route.ts` has already refused anything unauthenticated, oversized or
 * over budget).
 *
 * Stateless: a new server and transport per request, no session id, a plain
 * JSON answer, nothing kept between calls (planning/easy-mcp/README.md,
 * "Endpoint"). The server registers only the tools the key's scopes open, so
 * `tools/list` shows exactly those and a call to any other tool is answered
 * "not found" by the SDK itself. Each tool call is one or two in-process RPCs
 * made as the harness (`dispatchGatewayMethodAs`).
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
  const caller = buildApiKeyCaller(key, MCP_TOOLS);
  if (!caller) {
    // The route admits harness keys only (`isHarnessKey`), so this is a bug.
    throw new Error(`key ${key.id} reached the MCP server without a harness caller`);
  }
  const connection: McpConnection = {
    origin,
    contactHandle: async () => await readContactHandle(caller.contactId),
  };
  const server = new McpServer(
    { name: "easy", version: VERSION },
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
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

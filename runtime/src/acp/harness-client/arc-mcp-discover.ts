/**
 * MCP 2026-07-28's `server/discover`, which a harness that speaks that revision sends first (Claude Code's adapter
 * inside the ACP connection, `mcp-over-acp.ts`; Antigravity CLI through Arc's bridge, `arc-mcp-relay.ts`). The
 * gateway's server speaks the 2025 revisions, so it is answered from that server's `initialize`. Both routes answer it
 * here, so the two cannot drift.
 */

import { VERSION } from "../../version.js";

/** The revision a 2026 client is told the server speaks. */
export const MCP_DISCOVER_PROTOCOL_VERSION = "2026-07-28";
/** The revision the gateway's server is asked in. */
export const ROUTE_PROTOCOL_VERSION = "2025-06-18";
export const MCP_DISCOVER_METHOD = "server/discover";
export const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

export type McpOutcome = { result: unknown } | { error: { code: number; message: string; data?: unknown } };

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An answer of the gateway's server as an outcome: its `result`, or its `error` with a code and a message. */
export function mcpOutcomeOf(message: Fields): McpOutcome {
  if ("result" in message) {
    return { result: message.result };
  }
  const error = isFields(message.error) ? message.error : {};
  return {
    error: {
      code: typeof error.code === "number" ? error.code : -32603,
      message: typeof error.message === "string" ? error.message : "Player One's MCP refused the request",
      ...(error.data !== undefined ? { data: error.data } : {}),
    },
  };
}

/**
 * The answer to `server/discover`. `ask` sends the gateway's server one request as the session and answers its
 * response, or undefined when the session has no Arc MCP now; the answer is then undefined too.
 */
export async function answerServerDiscover(
  ask: (request: Fields) => Promise<Fields | undefined>,
): Promise<McpOutcome | undefined> {
  const answer = await ask({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: ROUTE_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "arc-mcp-over-acp", version: VERSION },
    },
  });
  if (!answer) {
    return undefined;
  }
  const initialized = mcpOutcomeOf(answer);
  if ("error" in initialized) {
    return initialized;
  }
  const result = isFields(initialized.result) ? initialized.result : {};
  return {
    result: {
      supportedVersions: [MCP_DISCOVER_PROTOCOL_VERSION],
      capabilities: isFields(result.capabilities) ? result.capabilities : {},
      ...(typeof result.instructions === "string" ? { instructions: result.instructions } : {}),
      ...(isFields(result.serverInfo) ? { _meta: { [META_SERVER_INFO]: result.serverInfo } } : {}),
    },
  };
}

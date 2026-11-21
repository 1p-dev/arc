/**
 * Arc's MCP catalogue for one harness session, prepared by the gateway before the session opens and handed to its
 * stdio bridge over the session's own socket (`mcp-credential-socket.ts`), so the bridge answers the harness's
 * `initialize` and first `tools/list` at once and relays everything else to `/mcp`.
 *
 * Why. Kimi Code 2.7.2 fixes the tool list it gives its model as a session opens: a server whose tools arrive later
 * reaches the harness and never its model (live check on host.example.com, 21 Nov 2026: 107 tools discovered, 24 given to the
 * model; with a stand-in, an HTTP server that answers in 60 ms is left out and one that answers at once is not). Arc's
 * route builds the agent's tool set per listing, which is slower than that window, so the list is built here first.
 *
 * It is asked of the route with the session's own credential, so it is the session's own agent's tools by its own
 * policy and no other's; it is kept for that credential only (`HarnessMcpCredentialSockets`), and a credential minted
 * again leaves the bridge to relay. Nothing here is a secret, and none of it is logged.
 */

import { type McpRelayDeps, postToArcMcpRoute, ROUTE_PROTOCOL_VERSION } from "./mcp-over-acp.js";

/** What the bridge answers from: the route's `initialize` answer and its first page of tools. */
export type ArcMcpCatalogue = {
  protocolVersion: string;
  capabilities: Record<string, unknown>;
  serverInfo?: Record<string, unknown>;
  instructions?: string;
  tools: unknown[];
  nextCursor?: string;
};

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The session's catalogue, or undefined when the route refused or failed (the bridge then relays as before). */
export async function fetchArcMcpCatalogue(
  access: { url: string; token: string },
  deps: McpRelayDeps = {},
): Promise<ArcMcpCatalogue | undefined> {
  try {
    const initialized = await postToArcMcpRoute(
      access,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: ROUTE_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "arc-harness-bridge", version: "1" },
        },
      },
      deps,
    );
    const init = isFields(initialized.result) ? initialized.result : undefined;
    if (!init || typeof init.protocolVersion !== "string") {
      return undefined;
    }
    const listed = await postToArcMcpRoute(access, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, deps);
    const list = isFields(listed.result) ? listed.result : undefined;
    if (!list || !Array.isArray(list.tools)) {
      return undefined;
    }
    return {
      protocolVersion: init.protocolVersion,
      capabilities: isFields(init.capabilities) ? init.capabilities : {},
      ...(isFields(init.serverInfo) ? { serverInfo: init.serverInfo } : {}),
      ...(typeof init.instructions === "string" ? { instructions: init.instructions } : {}),
      tools: list.tools,
      ...(typeof list.nextCursor === "string" ? { nextCursor: list.nextCursor } : {}),
    };
  } catch {
    return undefined;
  }
}

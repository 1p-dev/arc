/**
 * The MCP client SDK, loaded on first use. `pi-bundle-mcp-tools.ts` and
 * `browser/chrome-mcp.ts` import it dynamically where they start a server: a
 * static import put the SDK (about 0.1 s to load on a dev box, with its zod
 * copy) into the gateway's module load before it could listen, for a client
 * only a bundle MCP server or the Chrome browser tool ever starts.
 * `gateway/gateway-eager-graph.test.ts` keeps it out of the eager graph. The
 * guarded fetch under a remote server, and the signing one for a server bound
 * to a signed-request destination, ride the same boundary, since only a remote
 * MCP server reaches for them here.
 */
export { Client } from "@modelcontextprotocol/sdk/client/index.js";
export { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
export { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
export { createSignedDestinationFetch } from "../signed-requests/signed-fetch.js";
export { createRemoteMcpFetch } from "./mcp-remote-fetch.js";

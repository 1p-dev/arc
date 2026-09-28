/**
 * The MCP client SDK, loaded on first use. `pi-bundle-mcp-tools.ts` and
 * `browser/chrome-mcp.ts` import it dynamically where they start a server: a
 * static import put the SDK (about 0.1 s to load on a dev box, with its zod
 * copy) into the gateway's module load before it could listen, for a client
 * only a bundle MCP server or the Chrome browser tool ever starts.
 * `gateway/gateway-eager-graph.test.ts` keeps it out of the eager graph.
 */
export { Client } from "@modelcontextprotocol/sdk/client/index.js";
export { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

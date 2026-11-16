/**
 * Where Player One's MCP server answers on the gateway: one exact path, for a
 * harness's key and for a harness session's credential alike. Its own module
 * so the route (`http-route.ts`) and the ACP manager, which hands a harness
 * session the loopback address, name it once without loading the route.
 */
export const MCP_HTTP_PATH = "/mcp";

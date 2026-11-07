import type { INSTANCE_SIGNATURE_MCP_AUTH } from "../signed-requests/mcp-auth.js";

export type McpServerConfig = {
  command?: string;
  args?: string[];
  env?: Record<string, string | number | boolean>;
  cwd?: string;
  workingDirectory?: string;
  url?: string;
  /** A remote server's requests are signed with this instance's identity (`agents/mcp-remote.ts`). */
  auth?: typeof INSTANCE_SIGNATURE_MCP_AUTH;
  /** The signed-request destination a server with `auth: "instance-signature"` signs for. */
  destination?: string;
  /**
   * Attach this server's tools to every turn. Without it they are found by
   * search and attached by a load (`agents/embedded-pi-mcp.ts`).
   */
  resident?: boolean;
  [key: string]: unknown;
};

export type McpConfig = {
  /** Named MCP server definitions managed by Player One. */
  servers?: Record<string, McpServerConfig>;
};

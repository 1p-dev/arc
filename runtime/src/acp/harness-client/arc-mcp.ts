/**
 * Arc's own MCP in a harness session on this instance, for a harness that cannot take it inside its ACP connection
 * (Codex; Claude Code takes it there, `arc-mcp-over-acp.ts`): a stdio server the harness starts itself, the bridge
 * (`harness-mcp-bridge.mjs`), which relays to the gateway's loopback MCP route with the session's `eh_` credential.
 * The session's MCP list names only the bridge, its socket and the loopback address (`mcp-credential-socket.ts`
 * says why), so no secret is in what the harness keeps or puts on a command line. A session without a credential (a
 * harness Arc does not connect, a gateway serving TLS) gets none.
 *
 * The socket hands the credential to any process of the gateway's user that connects, so such a process could act
 * as the session's agent (security review of `arc/ha-int` 60122f12a3, L11). That stays for Codex until it takes MCP
 * over ACP; it is why a harness that can take it so never gets the bridge.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { readHarnessSessionMcpAccess } from "../../mcp-server/harness-session/credential.js";
import type { AcpStdioMcpServer } from "./delivery.js";
import type { HarnessMcpCredentialSockets } from "./mcp-credential-socket.js";

/** The name the harness lists Arc's server under (its tools read `mcp__player-one__...` in Claude Code). */
export const ARC_MCP_SERVER_NAME = "player-one";

const BRIDGE_FILE = "harness-mcp-bridge.mjs";

/**
 * The bridge script: beside this module in the source tree, and beside the chunk this module is bundled into in a
 * build, where `scripts/copy-harness-client-launch-files.ts` puts it.
 */
export function harnessMcpBridgePath(moduleUrl: string = import.meta.url): string {
  const dir = path.dirname(fileURLToPath(moduleUrl));
  const candidates = [path.join(dir, BRIDGE_FILE), path.join(dir, "..", BRIDGE_FILE)];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

export async function arcMcpServersFor(params: {
  sessionKey: string;
  definition: HarnessDefinition;
  sockets: HarnessMcpCredentialSockets;
  bridgePath?: string;
}): Promise<AcpStdioMcpServer[]> {
  const access = params.definition.mcp.arcMcp ? readHarnessSessionMcpAccess(params.sessionKey) : undefined;
  if (!access) {
    return [];
  }
  const socketPath = await params.sockets.socketPath(params.sessionKey);
  if (!socketPath) {
    return [];
  }
  return [
    {
      name: ARC_MCP_SERVER_NAME,
      command: process.execPath,
      args: [params.bridgePath ?? harnessMcpBridgePath(), socketPath, access.url],
      env: [],
    },
  ];
}

/**
 * How Arc's own MCP reaches a harness session (plan `harness-agents`, decision 12): the one place that reads the
 * harness definition's route (`mcp.arcMcp`, `canon/harnesses/types.ts`) and gives the session what that route needs,
 * with the session's `eh_` credential, which never goes on a command line, into a log or to a paired computer.
 *
 * - `over-acp` (Claude Code): inside the ACP connection (`arc-mcp-over-acp.ts`); no credential leaves the gateway.
 * - `stdio-bridge` (Codex): a stdio server the harness starts, the bridge (`harness-mcp-bridge.mjs`), named with its
 *   socket and the loopback address only (`mcp-credential-socket.ts` says why). The socket hands the credential to any
 *   process of the gateway's user that connects (security review of `arc/ha-int` 60122f12a3, L11), which is why a
 *   harness that can take MCP over ACP never gets the bridge.
 * - `http` (Kimi Code, OpenCode): an HTTP server in `session/new`, at the gateway's loopback `/mcp`, the credential in
 *   its `Authorization` header. Their adapter process is the session's own, so no other session's process holds it.
 * - `settings-home` (Pi): its adapter ignores `session/new`'s servers, so the entry is in the `mcp.json` of the agent
 *   folder Arc gives a routed session (`agents/harnesses/pi-endpoint-home.ts`), and the session's variable names an
 *   owner-only file holding the header (`mcp-credential-file.ts`). A session on Pi's own login gets none.
 *
 * On a paired computer only `over-acp` reaches a session (decision 11). A session without a credential (a gateway
 * serving TLS, a harness Arc does not connect) gets none, and so does one whose credential names an address that is
 * not this machine's loopback: `/mcp` takes an `eh_` credential only from there.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  HARNESS_ARC_MCP_AUTH_FILE_ENV,
  type HarnessDefinition,
  harnessArcMcpReaches,
} from "../../canon/harnesses/index.js";
import { readHarnessSessionMcpAccess } from "../../mcp-server/harness-session/credential.js";
import { readHarnessSessionEndpointAccess } from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntimeMcpServer } from "../runtime/types.js";
import type { ArcMcpOverAcp } from "./arc-mcp-over-acp.js";
import type { HarnessMcpCredentialFiles } from "./mcp-credential-file.js";
import type { HarnessMcpCredentialSockets } from "./mcp-credential-socket.js";

/** The name the harness lists Arc's server under (its tools read `mcp__player-one__...` in Claude Code). */
export const ARC_MCP_SERVER_NAME = "player-one";

const BRIDGE_FILE = "harness-mcp-bridge.mjs";

/** What a session is given for Arc's MCP: servers for its `session/new`, and variables for its own process. */
export type ArcMcpForSession = { servers: AcpRuntimeMcpServer[]; env: Record<string, string> };

const NONE: ArcMcpForSession = { servers: [], env: {} };

/**
 * The bridge script: beside this module in the source tree, and beside the chunk this module is bundled into in a
 * build, where `scripts/copy-harness-client-launch-files.ts` puts it.
 */
export function harnessMcpBridgePath(moduleUrl: string = import.meta.url): string {
  const dir = path.dirname(fileURLToPath(moduleUrl));
  const candidates = [path.join(dir, BRIDGE_FILE), path.join(dir, "..", BRIDGE_FILE)];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

/** A plain http address on this machine's loopback, with no userinfo: the only kind `/mcp` takes a credential from. */
export function isLoopbackMcpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "http:" &&
    !url.username &&
    !url.password &&
    (url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "localhost")
  );
}

/**
 * Whether a session has Arc's MCP now: it holds a credential, and its harness takes it where the session runs. What
 * its hand-over and first prompt say about Arc's tools follows this, so a session is never told of tools it lacks.
 */
export function harnessSessionHasArcMcp(params: {
  sessionKey: string;
  definition: HarnessDefinition;
  onComputer: boolean;
}): boolean {
  return (
    readHarnessSessionMcpAccess(params.sessionKey) !== undefined &&
    harnessArcMcpReaches(params.definition, {
      onComputer: params.onComputer,
      // Arc writes a routed session's settings home, as the client does for a key with the surface the harness speaks
      // (`harnessEndpointSpawn`); one without runs on the harness's own login.
      onArcSettingsHome: onArcSettingsHome(params.sessionKey, params.definition),
    })
  );
}

function onArcSettingsHome(sessionKey: string, definition: HarnessDefinition): boolean {
  const surface = definition.endpoint?.surface;
  return Boolean(surface && readHarnessSessionEndpointAccess(sessionKey)?.endpoints[surface]);
}

/** Where a session's credential lives while it runs: the bridge's sockets and the settings harnesses' files. */
export type ArcMcpHolders = {
  sockets: HarnessMcpCredentialSockets;
  files: HarnessMcpCredentialFiles;
  bridgePath?: string;
};

export async function arcMcpFor(params: {
  sessionKey: string;
  definition: HarnessDefinition;
  /** The session runs on a paired computer. */
  onComputer: boolean;
  /** The session runs on a settings home Arc writes (through Arc's endpoint), for a `settings-home` harness. */
  onArcSettingsHome: boolean;
  /** Arc's MCP inside the session's ACP connection, for an `over-acp` harness. */
  overAcp: ArcMcpOverAcp | undefined;
  holders: ArcMcpHolders;
}): Promise<ArcMcpForSession> {
  const { definition, sessionKey, holders } = params;
  if (
    !harnessArcMcpReaches(definition, { onComputer: params.onComputer, onArcSettingsHome: params.onArcSettingsHome })
  ) {
    return NONE;
  }
  const route = definition.mcp.arcMcp;
  if (route === "over-acp") {
    return { servers: params.overAcp?.servers() ?? [], env: {} };
  }
  const access = readHarnessSessionMcpAccess(sessionKey);
  if (!access || !isLoopbackMcpUrl(access.url)) {
    return NONE;
  }
  if (route === "stdio-bridge") {
    const socketPath = await holders.sockets.socketPath(sessionKey);
    return socketPath
      ? {
          servers: [
            {
              name: ARC_MCP_SERVER_NAME,
              command: process.execPath,
              args: [holders.bridgePath ?? harnessMcpBridgePath(), socketPath, access.url],
              env: [],
            },
          ],
          env: {},
        }
      : NONE;
  }
  if (route === "http") {
    return {
      servers: [
        {
          type: "http",
          name: ARC_MCP_SERVER_NAME,
          url: access.url,
          headers: [{ name: "Authorization", value: `Bearer ${access.token}` }], // secret-scan-ok: the session's own credential
        },
      ],
      env: {},
    };
  }
  if (route === "settings-home") {
    const file = await holders.files.path(sessionKey);
    return file ? { servers: [], env: { [HARNESS_ARC_MCP_AUTH_FILE_ENV]: file } } : NONE;
  }
  return NONE;
}

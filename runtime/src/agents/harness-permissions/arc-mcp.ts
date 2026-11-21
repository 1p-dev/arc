/**
 * Where Arc's own MCP may reach a harness session, and where its credential may go (plan `harness-agents`, decisions
 * 11 and 12). How each harness takes it is a fact of its definition (`mcp.arcMcp`, `canon/harnesses/types.ts`); whether
 * it may is decided here, and the client (`acp/harness-client/arc-mcp.ts`) gives a session only what this allows.
 *
 * - On a paired computer only MCP over ACP reaches a session: no key that opens Arc's tools may sit on a computer.
 * - A harness that takes it from Arc's settings home (Pi) has it only on that home, through Arc's endpoint: on its
 *   own login its home is the person's, which Arc never writes.
 * - The credential goes only to this machine's loopback route, the only place `/mcp` takes it from.
 */

import { type HarnessDefinition } from "../../canon/harnesses/index.js";
import { readHarnessSessionMcpAccess } from "../../mcp-server/harness-session/credential.js";
import { readHarnessSessionEndpointAccess } from "../../seat-keys/harness-session-registry.js";

/** Whether Arc's MCP reaches a session of the harness where it runs. */
export function harnessArcMcpReaches(
  definition: HarnessDefinition,
  where: { onComputer: boolean; onArcSettingsHome: boolean },
): boolean {
  const route = definition.mcp.arcMcp;
  if (where.onComputer) {
    return route === "over-acp";
  }
  return route === "settings-home" ? where.onArcSettingsHome : route !== "none";
}

/** A plain http address on this machine's loopback, with no userinfo: the only kind a credential may be sent to. */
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

/** Arc writes a routed session's settings home, as the client does for a key with the surface the harness speaks. */
function onArcSettingsHome(sessionKey: string, definition: HarnessDefinition): boolean {
  const surface = definition.endpoint?.surface;
  return Boolean(surface && readHarnessSessionEndpointAccess(sessionKey)?.endpoints[surface]);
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
      onArcSettingsHome: onArcSettingsHome(params.sessionKey, params.definition),
    })
  );
}

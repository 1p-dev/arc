/**
 * Whether a harness session has Arc's own MCP (plan `harness-agents`, decision 12; lane L). Every harness takes it, on
 * this installation and on a paired computer alike (Frank, 21 Nov 2026: "they should ALL be working the same way or
 * they're not working"), and its credential never leaves the gateway (`mcp-server/harness-session/in-process.ts`), so
 * a session has it exactly when it holds a credential. How each harness takes it is a fact of its definition
 * (`mcp.arcMcp`), given by the client (`acp/harness-client/arc-mcp.ts`). A computer whose Sidekick cannot carry the
 * bridge's relay is refused before the session starts there (`computer.ts`), so no session runs without it.
 */

import { readHarnessSessionMcpAccess } from "../../mcp-server/harness-session/credential.js";

/** Whether a session has Arc's MCP now. What its hand-over and first prompt say about Arc's tools follows this. */
export function harnessSessionHasArcMcp(params: { sessionKey: string }): boolean {
  return readHarnessSessionMcpAccess(params.sessionKey) !== undefined;
}

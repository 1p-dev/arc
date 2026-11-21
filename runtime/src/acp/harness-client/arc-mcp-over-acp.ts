/**
 * Arc's own MCP served inside one session's ACP connection (MCP-over-ACP, `mcp-over-acp.ts`), for a harness whose
 * adapter takes it (Claude Code's): on a paired computer, and on this instance too. No credential leaves the gateway:
 * the session lists `{ type: "acp", name, serverId }`, its adapter relays each MCP request as `mcp/message`, and the
 * client answers it from the gateway's own MCP route with the session's `eh_` credential.
 *
 * On this instance it replaces the stdio bridge for such a harness. The bridge took its credential from a socket that
 * handed it to whatever connected, and the socket's path was on the bridge's command line, so any process of the
 * gateway's user could act as another session's agent (security review of `arc/ha-int` 60122f12a3, L11). A harness
 * that takes no MCP over ACP has another route (`arc-mcp.ts`).
 */

import { randomUUID } from "node:crypto";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { readHarnessSessionMcpAccess } from "../../mcp-server/harness-session/credential.js";
import type { AcpRuntimeMcpServer } from "../runtime/types.js";
import { ARC_MCP_SERVER_NAME } from "./arc-mcp.js";
import type { HarnessConnection } from "./connection.js";
import { relayArcMcpMessage } from "./mcp-over-acp.js";

/** Whether Arc's MCP reaches this harness inside its ACP connection (its route, `arc-mcp.ts`). */
export function arcMcpGoesOverAcp(definition: HarnessDefinition): boolean {
  return definition.mcp.arcMcp === "over-acp";
}

export class ArcMcpOverAcp {
  /** Its id inside the connection: random, so another session of the same adapter cannot name it. */
  private readonly serverId = `player-one:${randomUUID()}`;
  private unserve: () => void = () => {};

  constructor(
    private readonly sessionKey: string,
    private readonly relay: typeof relayArcMcpMessage = relayArcMcpMessage,
  ) {}

  /** Arc's MCP in the session's `mcpServers`, while the session has a credential. */
  servers(): AcpRuntimeMcpServer[] {
    return readHarnessSessionMcpAccess(this.sessionKey)
      ? [{ type: "acp", name: ARC_MCP_SERVER_NAME, serverId: this.serverId }]
      : [];
  }

  /** Serves it on the connection the session opened on. */
  attach(connection: HarnessConnection): void {
    this.unserve();
    this.unserve = connection.serveMcp(this.serverId, (envelope) =>
      this.relay({ sessionKey: this.sessionKey, envelope }),
    );
  }

  detach(): void {
    this.unserve();
    this.unserve = () => {};
  }
}

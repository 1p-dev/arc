/**
 * How Arc's own MCP reaches a harness session (plan `harness-agents`, decision 12; lane L): the one place that reads
 * the harness definition's route (`mcp.arcMcp`, `canon/harnesses/types.ts`) and gives the session what that route
 * needs. Every harness has it, on this installation and on a paired computer alike (Frank, 21 Nov 2026), and the
 * session's `eh_` credential never leaves the gateway: each route hands the gateway MCP messages, which it answers in
 * its own process (`mcp-server/harness-session/in-process.ts`).
 *
 * - `over-acp` (Claude Code): inside the ACP connection (`arc-mcp-over-acp.ts`).
 * - `stdio-bridge` (every other harness): Arc's bridge (`arc-mcp-bridge-script.ts`), a fixed Node script the harness
 *   starts, whose upstream is a Unix socket named by `HARNESS_ARC_MCP_RELAY_ENV`, served by the session's relay
 *   (`arc-mcp-relay.ts`): the gateway's own socket here (`arc-mcp-relay-socket.ts`), Sidekick's on a paired computer,
 *   asked for through the session's stream (`relay` here, `AcpLaunch.relay`). Before the session opens the relay asks
 *   for the session's catalogue, which every connection is greeted with, so the bridge answers `initialize` and the
 *   first `tools/list` at once (Kimi Code fixes its model's tools as a session opens). The bridge goes in the
 *   session's `session/new`, with the socket's path in its entry; for a harness that refuses stdio servers there and
 *   takes them at launch (`mcp.launchFlag`, GitHub Copilot CLI), it goes on the adapter's command line instead, with
 *   no environment of its own: the harness hands its own environment to the servers it starts (Copilot CLI 1.0.114,
 *   seen), which carries the socket's path here and on a paired computer alike, where it is known only once the
 *   process has started.
 *
 * A session without a credential (a harness Arc does not connect) gets none.
 */

import { HARNESS_ARC_MCP_RELAY_ENV, type HarnessDefinition } from "../../canon/harnesses/index.js";
import { readHarnessSessionMcpAccess } from "../../mcp-server/harness-session/credential.js";
import { ARC_MCP_MISSING_LEAD } from "../runtime/arc-mcp-missing.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import type { AcpRuntimeMcpServer } from "../runtime/types.js";
import { arcMcpBridgeServer } from "./arc-mcp-bridge-script.js";
import type { ArcMcpOverAcp } from "./arc-mcp-over-acp.js";
import type { ArcMcpRelaySockets } from "./arc-mcp-relay-socket.js";
import { ArcMcpRelay, type ArcMcpRelayDeps } from "./arc-mcp-relay.js";
import type { AcpLaunchRelay } from "./transport.js";

export { ARC_MCP_SERVER_NAME } from "./arc-mcp-bridge-script.js";

/** What a session is given for Arc's MCP. */
export type ArcMcpForSession = {
  /**
   * Arc's MCP for the session's `session/new`, once the relay's socket is known: on a paired computer Sidekick makes it
   * when the session's process starts, so it is known only then.
   */
  servers: (relayPath: string | undefined) => AcpRuntimeMcpServer[];
  /** Variables for the session's own process. */
  env: Record<string, string>;
  /** On a paired computer: the relay the session's stream asks Sidekick for. */
  relay?: AcpLaunchRelay;
  /** For a harness that takes stdio servers only at launch (`mcp.launchFlag`): the arguments that add Arc's bridge. */
  launchArgs?: string[];
};

/**
 * Arc's bridge as the arguments of a harness's launch flag (`mcp.launchFlag`): its MCP config as JSON, with the bridge
 * as a local server that takes the relay's socket from the harness's own environment. Nothing secret: the fixed script
 * and the flag. Copilot CLI's `local` type, with every tool allowed.
 */
export function arcMcpLaunchArgs(flag: string, onComputer: boolean, node?: string): string[] {
  const { name, command, args } = arcMcpBridgeServer({ relayPath: "", onComputer, ...(node ? { node } : {}) });
  return [flag, JSON.stringify({ mcpServers: { [name]: { type: "local", command, args, tools: ["*"] } } })];
}

const NONE: ArcMcpForSession = { servers: () => [], env: {} };

/** What holds each session's relay while it runs, and how it is reached. */
export type ArcMcpHolders = {
  sockets: ArcMcpRelaySockets;
  relays: Map<string, ArcMcpRelay>;
  /** How a relay answers and finds its catalogue; tests hand in their own. */
  relayDeps?: ArcMcpRelayDeps;
};

/** The session's relay, made once and kept while the session runs. */
export function arcMcpRelayOf(holders: ArcMcpHolders, sessionKey: string): ArcMcpRelay {
  let relay = holders.relays.get(sessionKey);
  if (!relay) {
    relay = new ArcMcpRelay(sessionKey, holders.relayDeps);
    holders.relays.set(sessionKey, relay);
  }
  return relay;
}

/** Ends the session's relay: every connection it serves, and its socket here. */
export async function closeArcMcpRelay(holders: ArcMcpHolders, sessionKey: string): Promise<void> {
  holders.relays.get(sessionKey)?.closeAll();
  holders.relays.delete(sessionKey);
  await holders.sockets.close(sessionKey);
}

export async function arcMcpFor(params: {
  sessionKey: string;
  definition: HarnessDefinition;
  /** The session runs on a paired computer. */
  onComputer: boolean;
  /** The Node the session's place starts Arc's bridge with (`place.findNode()`). */
  node?: string;
  /** Arc's MCP inside the session's ACP connection, for an `over-acp` harness. */
  overAcp: ArcMcpOverAcp | undefined;
  holders: ArcMcpHolders;
}): Promise<ArcMcpForSession> {
  const { definition, sessionKey, holders } = params;
  if (definition.mcp.arcMcp === "over-acp") {
    const servers = params.overAcp?.servers() ?? [];
    return { servers: () => servers, env: {} };
  }
  if (!readHarnessSessionMcpAccess(sessionKey)) {
    return NONE;
  }
  const relay = arcMcpRelayOf(holders, sessionKey);
  relay.setWarnUnattachedClose(definition.mcp.attachesAtOpen === true);
  await relay.prepare();
  const launchFlag = definition.mcp.launchFlag;
  const launchArgs = launchFlag ? arcMcpLaunchArgs(launchFlag, params.onComputer, params.node) : undefined;
  const servers = (relayPath: string | undefined): AcpRuntimeMcpServer[] =>
    relayPath && !launchArgs
      ? [
          arcMcpBridgeServer({
            relayPath,
            onComputer: params.onComputer,
            ...(params.node ? { node: params.node } : {}),
          }),
        ]
      : [];
  if (params.onComputer) {
    return {
      servers,
      env: {},
      relay: {
        env: HARNESS_ARC_MCP_RELAY_ENV,
        greeting: relay.greeting(),
        sameSession: definition.mcp.serversInSession === true,
        // Bound to the run this launch starts in: a connection the gateway first hears of later, after the run is
        // over, gets nothing (security review of lane L, M1).
        serve: relay.serverFor(relay.run()),
      },
      ...(launchArgs ? { launchArgs } : {}),
    };
  }
  const socketPath = await holders.sockets.socketPath(relay);
  if (!socketPath) {
    throw new AcpRuntimeError(
      "ACP_SESSION_INIT_FAILED",
      `${ARC_MCP_MISSING_LEAD}: its local MCP relay socket could not be opened for this session, so the turn was stopped before starting the harness.`,
    );
  }
  return {
    servers: () => servers(socketPath),
    env: { [HARNESS_ARC_MCP_RELAY_ENV]: socketPath },
    ...(launchArgs ? { launchArgs } : {}),
  };
}

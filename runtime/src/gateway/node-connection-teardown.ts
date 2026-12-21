import { failCdpRelayEndpointForNode } from "../browser/cdp-relay/registry.js";
import { notifyNodeProcessStreamNodeDisconnected } from "../infra/node-process-streams.js";
import { readSidekickModeFromCaps } from "../infra/sidekick-mode.js";
import { sidekickComputerName } from "../infra/sidekick-node-prompt.js";
import { removeRemoteNodeInfo } from "../infra/skills-remote.js";
import { recordNodeDisconnect } from "./node-last-disconnect.js";
import type { NodeRegistry } from "./node-registry.js";
import { clearInstanceOverviewNodeWatcher } from "./server/instance-overview-events.js";
import { announceSidekickConnectionChange } from "./sidekick-mode-entry.js";

/**
 * Everything the gateway holds for ONE node connection, dropped together.
 *
 * The socket close handler is not the only place a node connection ends any
 * more: `node.unpair.self` ends one deliberately, and it has to leave the same
 * state behind. Five things hang off a live node -- the registry entry, its
 * remote skill/bin inventory, its chat subscriptions, its `instance.overview`
 * watch and any CDP relay endpoint serving its browser -- and dropping four of
 * them is not a smaller bug than dropping none: a stale overview watcher keeps
 * pushing at a nodeId nobody is listening on.
 *
 * Returns the nodeId that was registered on this connection, or null when the
 * connection had none (an operator, or a node already torn down).
 */
export function teardownNodeConnection(params: {
  connId: string;
  nodeRegistry: NodeRegistry;
  nodeUnsubscribeAll: (nodeId: string) => void;
}): string | null {
  // Read the closing session BEFORE it is dropped: the disconnect entry names
  // the computer and the mode it was in, and neither survives the unregister.
  // A superseded connection owns no session, so this is undefined for exactly
  // the closes that must change nothing.
  const session = params.nodeRegistry.sessionForConnection(params.connId);
  const nodeId = params.nodeRegistry.unregister(params.connId);
  if (!nodeId) {
    return null;
  }
  recordNodeDisconnect(nodeId);
  if (session) {
    const mode = readSidekickModeFromCaps(session.caps);
    announceSidekickConnectionChange({
      nodeId,
      connected: false,
      computer: sidekickComputerName(session),
      ...(mode ? { mode } : {}),
    });
  }
  removeRemoteNodeInfo(nodeId);
  // A CDP relay endpoint for this node is a loopback socket onto a browser that
  // has gone. Fail it rather than detach it: there is nothing left to send a
  // detach to, and whoever is holding the Playwright connection must be told
  // why it ended instead of waiting out its own timeout.
  void failCdpRelayEndpointForNode(nodeId, "the browser disconnected");
  notifyNodeProcessStreamNodeDisconnected(nodeId);
  params.nodeUnsubscribeAll(nodeId);
  // The overview watch is per CONNECTION, like the subscriptions above:
  // a reconnecting companion asks again before it is pushed to.
  clearInstanceOverviewNodeWatcher(nodeId);
  return nodeId;
}

import { removeRemoteNodeInfo } from "../infra/skills-remote.js";
import type { NodeRegistry } from "./node-registry.js";
import { clearInstanceOverviewNodeWatcher } from "./server/instance-overview-events.js";

/**
 * Everything the gateway holds for ONE node connection, dropped together.
 *
 * The socket close handler is not the only place a node connection ends any
 * more: `node.unpair.self` ends one deliberately, and it has to leave the same
 * state behind. Four things hang off a live node -- the registry entry, its
 * remote skill/bin inventory, its chat subscriptions and its `instance.overview`
 * watch -- and dropping three of them is not a smaller bug than dropping none:
 * a stale overview watcher keeps pushing at a nodeId nobody is listening on.
 *
 * Returns the nodeId that was registered on this connection, or null when the
 * connection had none (an operator, or a node already torn down).
 */
export function teardownNodeConnection(params: {
  connId: string;
  nodeRegistry: NodeRegistry;
  nodeUnsubscribeAll: (nodeId: string) => void;
}): string | null {
  const nodeId = params.nodeRegistry.unregister(params.connId);
  if (!nodeId) {
    return null;
  }
  removeRemoteNodeInfo(nodeId);
  params.nodeUnsubscribeAll(nodeId);
  // The overview watch is per CONNECTION, like the subscriptions above:
  // a reconnecting companion asks again before it is pushed to.
  clearInstanceOverviewNodeWatcher(nodeId);
  return nodeId;
}

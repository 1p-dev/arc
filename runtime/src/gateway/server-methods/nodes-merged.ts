import { listDevicePairing } from "../../infra/device-pairing.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * Merges paired devices from disk with live connected nodes from `nodeRegistry`.
 * Best-effort: returns an empty list if pairing metadata cannot be read.
 */
export async function listMergedNodes(
  nodeRegistry: GatewayRequestContext["nodeRegistry"] | undefined,
): Promise<NodeListNode[]> {
  try {
    const pairedList = await listDevicePairing();
    const connected = nodeRegistry?.listConnected?.() ?? [];
    const liveById = new Map(connected.map((node) => [node.nodeId, node]));
    const merged = new Map<string, NodeListNode>();
    for (const paired of pairedList.paired) {
      const live = liveById.get(paired.deviceId);
      merged.set(paired.deviceId, {
        nodeId: paired.deviceId,
        displayName: live?.displayName ?? paired.displayName,
        label: live?.label ?? paired.label,
        platform: live?.platform ?? paired.platform,
        hardware: live?.hardware ?? paired.hardware,
        machineId: live?.machineId ?? paired.machineId,
        caps: live?.caps ?? [],
        commands: live?.commands ?? [],
        paired: true,
        connected: Boolean(live),
      });
    }
    for (const live of connected) {
      if (!merged.has(live.nodeId)) {
        merged.set(live.nodeId, {
          nodeId: live.nodeId,
          displayName: live.displayName,
          label: live.label,
          platform: live.platform,
          hardware: live.hardware,
          machineId: live.machineId,
          caps: live.caps ?? [],
          commands: live.commands ?? [],
          paired: false,
          connected: true,
        });
      }
    }
    return [...merged.values()];
  } catch {
    return [];
  }
}

/**
 * How Arc's ACP client reaches a harness agent's paired computer (`acp/harness-client/computer-session.ts`), from the
 * gateway's node registry: the Sidekick transport in process, with the node command policy (lane E's
 * `sidekickTransportDeps`), what the registry knows of the computer now, and the public address its harness calls its
 * models at.
 */

import type { HarnessComputerDeps } from "../acp/harness-client/computer-session.js";
import { publicHarnessEndpoints } from "../acp/harness-client/session-facts.js";
import { SidekickTransport } from "../acp/harness-client/transport-sidekick.js";
import {
  readSidekickProcessStreamLimitFromCaps,
  sidekickNodeServesProcessStreamOpenKeys,
  sidekickNodeServesProcessStreamRelay,
} from "../infra/sidekick-process-stream.js";
import type { NodeRegistry } from "./node-registry.js";
import { sidekickTransportDeps } from "./sidekick-transport-deps.js";

export function harnessComputerDeps(
  registry: Pick<NodeRegistry, "invoke" | "get"> & Partial<Pick<NodeRegistry, "waitForNode">>,
): HarnessComputerDeps {
  const transportDeps = sidekickTransportDeps(registry);
  const waitForNode = registry.waitForNode?.bind(registry);
  return {
    transport: (nodeId) => new SidekickTransport(nodeId, transportDeps),
    facts: (nodeId) => {
      const node = registry.get(nodeId);
      if (!node) {
        return { connected: false };
      }
      const streamLimit = readSidekickProcessStreamLimitFromCaps(node.caps);
      return {
        connected: true,
        relay: sidekickNodeServesProcessStreamRelay(node),
        openKeys: sidekickNodeServesProcessStreamOpenKeys(node),
        ...(streamLimit !== undefined ? { streamLimit } : {}),
        connection: node.connId,
        ...(node.platform ? { platform: node.platform } : {}),
        ...(node.version ? { sidekickVersion: node.version } : {}),
        ...((node.label ?? node.displayName) ? { displayName: node.label ?? node.displayName } : {}),
      };
    },
    ...(waitForNode ? { waitForConnected: waitForNode } : {}),
    publicEndpoints: () => publicHarnessEndpoints(),
  };
}

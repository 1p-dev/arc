/**
 * How Arc's ACP client reaches a harness agent's paired computer (`acp/harness-client/computer-session.ts`), from the
 * gateway's node registry: the Sidekick transport in process, with the node command policy (lane E's
 * `sidekickTransportDeps`), what the registry knows of the computer now, and the public address its harness calls its
 * models at.
 */

import type { HarnessComputerDeps } from "../acp/harness-client/computer-session.js";
import { publicHarnessEndpoints } from "../acp/harness-client/session-facts.js";
import { SidekickTransport } from "../acp/harness-client/transport-sidekick.js";
import { harnessComputerFacts } from "./harness-computer-facts.js";
import type { NodeRegistry } from "./node-registry.js";
import { sidekickTransportDeps } from "./sidekick-transport-deps.js";

export function harnessComputerDeps(
  registry: Pick<NodeRegistry, "invoke" | "get"> & Partial<Pick<NodeRegistry, "waitForNode">>,
): HarnessComputerDeps {
  const transportDeps = sidekickTransportDeps(registry);
  const waitForNode = registry.waitForNode?.bind(registry);
  return {
    transport: (nodeId) => new SidekickTransport(nodeId, transportDeps),
    facts: (nodeId) => harnessComputerFacts(registry.get(nodeId)),
    ...(waitForNode ? { waitForConnected: waitForNode } : {}),
    publicEndpoints: () => publicHarnessEndpoints(),
  };
}

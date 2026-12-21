import { randomUUID } from "node:crypto";
import type { SidekickTransportDeps } from "../acp/harness-client/transport-sidekick.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { NODE_NOT_CONNECTED } from "../infra/node-process-stream-call.js";
import { isNodeCommandAllowed, resolveNodeCommandAllowlist } from "./node-command-policy.js";
import type { NodeRegistry } from "./node-registry.js";

/**
 * What `SidekickTransport` needs from the gateway, in one place: the node
 * registry's own invoke, in process, and the node command policy that
 * `node.invoke` applies, read on every call.
 *
 * Process streams never go through the `node.invoke` method, which refuses
 * them: that method is open to every operator client and to an agent's
 * `nodes` tool, and a stream carries a harness's ACP and its keys. So the
 * harness client is the only sender, and this is how it is wired (lane B:
 * `new SidekickTransport(nodeId, sidekickTransportDeps(context.nodeRegistry))`).
 */
export function sidekickTransportDeps(
  registry: Pick<NodeRegistry, "invoke" | "get">,
  config: () => PlayerOneConfig = loadConfig,
): SidekickTransportDeps {
  return {
    invoke: ({ nodeId, command, params, timeoutMs }) =>
      registry.invoke({ nodeId, command, params, timeoutMs, idempotencyKey: randomUUID() }),
    connected: (nodeId) => registry.get(nodeId) !== undefined,
    node: (nodeId) => {
      const node = registry.get(nodeId);
      return node
        ? {
            displayName: node.label ?? node.displayName,
            ...(node.platform ? { platform: node.platform } : {}),
            caps: node.caps,
            commands: node.commands,
          }
        : undefined;
    },
    allowed: (nodeId, command) => {
      const node = registry.get(nodeId);
      if (!node) {
        return { ok: false, reason: "node not connected", code: NODE_NOT_CONNECTED };
      }
      const verdict = isNodeCommandAllowed({
        command,
        declaredCommands: node.commands,
        allowlist: resolveNodeCommandAllowlist(config(), node),
      });
      return verdict.ok ? { ok: true } : { ok: false, reason: verdict.reason };
    },
  };
}

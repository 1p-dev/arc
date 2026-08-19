import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import type { OpenClawConfig } from "./config.js";
import type {
  AgentAcpBinding,
  AgentBinding,
  AgentDeliveryBinding,
  AgentRouteBinding,
} from "./types.agents.js";

export type ConfiguredBindingRule = AgentBinding;

/**
 * Absent `type` means `route`, because bindings predate the field. Every other
 * kind must be named explicitly: a fall-through default would put a new binding
 * kind into inbound route resolution, which is the one place it must never reach.
 */
function normalizeBindingType(binding: AgentBinding): "route" | "acp" | "delivery" {
  if (binding.type === "acp") {
    return "acp";
  }
  if (binding.type === "delivery") {
    return "delivery";
  }
  return "route";
}

export function isRouteBinding(binding: AgentBinding): binding is AgentRouteBinding {
  return normalizeBindingType(binding) === "route";
}

export function isAcpBinding(binding: AgentBinding): binding is AgentAcpBinding {
  return normalizeBindingType(binding) === "acp";
}

export function listConfiguredBindings(cfg: OpenClawConfig): AgentBinding[] {
  return Array.isArray(cfg.bindings) ? cfg.bindings : [];
}

export function listRouteBindings(cfg: OpenClawConfig): AgentRouteBinding[] {
  return listConfiguredBindings(cfg).filter(isRouteBinding);
}

export function listAcpBindings(cfg: OpenClawConfig): AgentAcpBinding[] {
  return listConfiguredBindings(cfg).filter(isAcpBinding);
}

export function isDeliveryBinding(binding: AgentBinding): binding is AgentDeliveryBinding {
  return normalizeBindingType(binding) === "delivery";
}

export function listDeliveryBindings(cfg: OpenClawConfig): AgentDeliveryBinding[] {
  return listConfiguredBindings(cfg).filter(isDeliveryBinding);
}

/**
 * Which of an instance's bindings belong to an agent being deleted.
 *
 * ONE implementation, deliberately, because there are two delete paths -- the
 * CLI (`agents delete`) and the plugin tool (`agent_delete`) -- and until
 * 2026-08-19 they disagreed: the CLI filtered bindings and the tool, which
 * describes itself as "the ONLY sanctioned delete path", removed none. Keeping
 * two filters in agreement by discipline is what produced that, so both paths
 * call this.
 *
 * The two kinds are separated rather than merged because they behave
 * differently after the agent is gone, and an operator reading "removed 2
 * bindings" should be able to tell which kind:
 *
 * - A ROUTE binding names an agent. With the agent gone it is inert and STAYS
 *   inert -- `resolveAgentRoute` marks the scope matched-with-invalid-agent and
 *   drops the route rather than falling through to the default agent, because
 *   the operator configured that scope on purpose. It fails closed, loudly.
 * - A DELIVERY pin names a SESSION. With the agent gone it is merely inert, and
 *   a later agent recreated under the same id makes it SILENTLY REACTIVATE,
 *   pointing that agent's main chat at the old destination. There is no dead
 *   state for a destination, so this is a wrong-recipient risk of the kind #437
 *   exists to remove.
 *
 * THE TRAP, and the reason the pin match is session-keyed: a delivery binding
 * has no `agentId`, and `normalizeAgentId(undefined)` resolves to the DEFAULT
 * agent id. A filter written as `normalizeAgentId(b.agentId) === id` therefore
 * matches EVERY pin on the box the moment the default agent is deleted. Match
 * on the session the pin names instead.
 */
export type AgentBindingPartition = {
  /** Bindings unrelated to this agent. */
  kept: AgentBinding[];
  /** Route/ACP bindings that named the deleted agent. */
  removedRoutes: AgentBinding[];
  /** Delivery pins whose pinned session belonged to the deleted agent. */
  removedPins: AgentDeliveryBinding[];
};

export function partitionBindingsForDeletedAgent(
  bindings: readonly AgentBinding[] | undefined,
  agentId: string,
): AgentBindingPartition {
  const id = normalizeAgentId(agentId);
  const partition: AgentBindingPartition = { kept: [], removedRoutes: [], removedPins: [] };
  for (const binding of bindings ?? []) {
    if (isDeliveryBinding(binding)) {
      if (resolveAgentIdFromSessionKey(binding.sessionKey) === id) {
        partition.removedPins.push(binding);
      } else {
        partition.kept.push(binding);
      }
      continue;
    }
    if (normalizeAgentId(binding.agentId) === id) {
      partition.removedRoutes.push(binding);
    } else {
      partition.kept.push(binding);
    }
  }
  return partition;
}

/**
 * Bindings that name an agent and match inbound traffic. Delivery bindings do
 * neither, so every surface that asks "which agent is bound to what" must narrow
 * through this rather than reading fields off the raw union.
 */
export function isAgentTargetedBinding(
  binding: AgentBinding,
): binding is AgentRouteBinding | AgentAcpBinding {
  return !isDeliveryBinding(binding);
}

export function listAgentTargetedBindings(
  bindings: readonly AgentBinding[] | undefined,
): (AgentRouteBinding | AgentAcpBinding)[] {
  return (bindings ?? []).filter(isAgentTargetedBinding);
}

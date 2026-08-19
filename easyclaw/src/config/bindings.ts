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

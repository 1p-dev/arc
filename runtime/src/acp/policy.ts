import { getAgentHarness } from "../agents/agent-harness/store.js";
import { isHarnessId } from "../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../config/config.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { AcpRuntimeError } from "./runtime/errors.js";

const ACP_DISABLED_MESSAGE = "ACP is disabled by policy (`acp.enabled=false`).";
const ACP_DISPATCH_DISABLED_MESSAGE = "ACP dispatch is disabled by policy (`acp.dispatch.enabled=false`).";

export type AcpDispatchPolicyState = "enabled" | "acp_disabled" | "dispatch_disabled";

export function isAcpEnabledByPolicy(cfg: PlayerOneConfig): boolean {
  return cfg.acp?.enabled !== false;
}

export function resolveAcpDispatchPolicyState(cfg: PlayerOneConfig): AcpDispatchPolicyState {
  if (!isAcpEnabledByPolicy(cfg)) {
    return "acp_disabled";
  }
  // ACP dispatch is enabled unless explicitly disabled.
  if (cfg.acp?.dispatch?.enabled === false) {
    return "dispatch_disabled";
  }
  return "enabled";
}

export function isAcpDispatchEnabledByPolicy(cfg: PlayerOneConfig): boolean {
  return resolveAcpDispatchPolicyState(cfg) === "enabled";
}

export function resolveAcpDispatchPolicyMessage(cfg: PlayerOneConfig): string | null {
  const state = resolveAcpDispatchPolicyState(cfg);
  if (state === "acp_disabled") {
    return ACP_DISABLED_MESSAGE;
  }
  if (state === "dispatch_disabled") {
    return ACP_DISPATCH_DISABLED_MESSAGE;
  }
  return null;
}

export function resolveAcpDispatchPolicyError(cfg: PlayerOneConfig): AcpRuntimeError | null {
  const message = resolveAcpDispatchPolicyMessage(cfg);
  if (!message) {
    return null;
  }
  return new AcpRuntimeError("ACP_DISPATCH_DISABLED", message);
}

/**
 * The harness `acp.allowedAgents` is checked against for `agentOrHarness`: a
 * harness's own name is that harness, and a harness agent's id is the harness
 * its `agent_harness` row names (round contract 3). The list holds harness
 * names, so a harness agent is allowed exactly when its harness is. An id that
 * is neither is checked as it is, as before harness agents; a row that cannot
 * be read gives no harness, so such an agent is checked by its own id, which a
 * list of harnesses does not hold.
 */
export function acpPolicyHarnessOf(agentOrHarness: string): string {
  const id = normalizeAgentId(agentOrHarness);
  if (isHarnessId(id)) {
    return id;
  }
  try {
    return getAgentHarness(id)?.harness ?? id;
  } catch {
    return id;
  }
}

export function isAcpAgentAllowedByPolicy(cfg: PlayerOneConfig, agentOrHarness: string): boolean {
  const allowed = (cfg.acp?.allowedAgents ?? []).map((entry) => normalizeAgentId(entry)).filter(Boolean);
  if (allowed.length === 0) {
    return true;
  }
  return allowed.includes(acpPolicyHarnessOf(agentOrHarness));
}

export function resolveAcpAgentPolicyError(cfg: PlayerOneConfig, agentOrHarness: string): AcpRuntimeError | null {
  if (isAcpAgentAllowedByPolicy(cfg, agentOrHarness)) {
    return null;
  }
  return new AcpRuntimeError(
    "ACP_SESSION_INIT_FAILED",
    `ACP agent "${acpPolicyHarnessOf(agentOrHarness)}" is not allowed by policy.`,
  );
}

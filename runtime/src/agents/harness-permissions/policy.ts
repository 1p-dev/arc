/**
 * The installation's switches for coding harnesses, and which harness an agent
 * runs on as those switches read it: ACP on (`acp.enabled`), its dispatch on
 * (`acp.dispatch.enabled`), and the harnesses the operator allows
 * (`acp.allowedAgents`, which names harnesses, so a harness agent is checked by
 * its row's harness, round contract 3). Who counts as a harness recipient in
 * the Vault reads the same list (`harnessRecipientOf`).
 */

import { AcpRuntimeError } from "../../acp/runtime/errors.js";
import { isHarnessId } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { isValidAgentId, normalizeAgentId } from "../../routing/session-key.js";
import { getAgentHarness } from "../agent-harness/store.js";

const ACP_DISABLED_MESSAGE = "ACP is disabled by policy (`acp.enabled=false`).";
const ACP_DISPATCH_DISABLED_MESSAGE = "ACP dispatch is disabled by policy (`acp.dispatch.enabled=false`).";

/** The setting that lists the allowed harnesses, for text that tells a person where to change it. */
export const ALLOWED_HARNESSES_SETTING = "acp.allowedAgents";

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

/** The text of an id or list entry, trimmed, or undefined when there is none. */
function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * A harness agent as a Vault grant names it: the lower-case agent id its session
 * keys carry (`agent:claude:acp:...`, `agent:robin:acp:...`), a recipient as
 * itself (harness agents plan, decision 14 and contract 8). The seeded
 * `claude` and `codex` have their harness's own name, so a grant made to the
 * `claude` harness before harness agents is the seeded agent's.
 *
 * Undefined when the text is not a safe id, when it is neither a harness's
 * name nor an agent whose record runs on one (`acpPolicyHarnessOf`), or when
 * the operator limited the harnesses (`acp.allowedAgents`, which names
 * harnesses) and its harness is not one of them. An ordinary agent is never a
 * harness recipient, so a `harness` grant can never reach one, and its own
 * `agent` grants never reach its harness sessions.
 */
export function harnessRecipientOf(
  config: { acp?: { allowedAgents?: string[] } } | undefined,
  value: string,
  harnessOf: (agentId: string) => string = acpPolicyHarnessOf,
): string | undefined {
  const normalized = textOf(value);
  if (!normalized || !isValidAgentId(normalized)) {
    return undefined;
  }
  const id = normalized.toLowerCase();
  const harness = harnessOf(id);
  if (!isHarnessId(harness)) {
    return undefined;
  }
  const allowed = (config?.acp?.allowedAgents ?? [])
    .map((entry) => textOf(entry)?.toLowerCase())
    .filter((entry): entry is string => Boolean(entry));
  return allowed.length === 0 || allowed.includes(harness) ? id : undefined;
}

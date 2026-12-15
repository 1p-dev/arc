/**
 * "Tool X not found": the shape of the message and the four cases it can mean.
 *
 * One home for the not-found vocabulary, so the plugin's failure trackers, the
 * loop breaker beside this file and the runtime's own consumers cannot drift
 * apart on either the regex or the ranking. (The Player One circuit breaker keeps
 * its own copy of the shape in `agents/tools/tool-error-context.ts`; it
 * predates this owner and is a separate decision.)
 *
 * The remedy sentence lives here too: per-agent policy is operator-managed
 * through one authority, and every surface that explains a policy denial to a
 * model says it the same way.
 */

import { getTool } from "../registry/catalog.js";
import { readAgentToolAllowlistSync } from "./allowlist.js";
import { isOwnerOnlyToolName } from "./owner-only.js";
import { resolveSubagentToolDenial } from "./subagent-policy.js";
import { heldInPlaceRemedy } from "./teammate-tools.js";

/**
 * The "Tool X not found / is not available" message shape, in the two forms the
 * failure trackers need.
 *
 * - CAPTURE form: anchored on a literal `Tool `, group 1 = the tool name. Used
 *   where the name has to be recovered to classify the failure.
 * - TEST form: quote-aware (`Tool \`x\` is not available`), word-boundary
 *   anchored, no capture. Used for a boolean "is this a not-found failure" check.
 */
export const TOOL_NOT_FOUND_CAPTURE_REGEX = /Tool\s+([A-Za-z0-9_:.-]+)\s+(?:not found|is not available)/i;
export const TOOL_NOT_FOUND_MESSAGE_REGEX = /\btool\s+["'`]?[A-Za-z0-9_:.-]+["'`]?\s+(?:not found|is not available)\b/i;

export type NotFoundCase = "unknown" | "not_loaded" | "policy_denied" | "owner_only";

export type NotFoundClassification = {
  notFoundCase: NotFoundCase;
};

/**
 * Classify a dispatch-time "Tool X not found" into the four cases the model
 * must handle differently. Synchronous (hook-safe) and fail-closed when the
 * policy authority is unavailable.
 *
 * - allowlist excludes the tool       -> policy_denied (registered, role-gated)
 * - in role, owner-only NAME          -> owner_only (stripped for non-owner sender)
 * - allowlist null/includes it, registry has it -> not_loaded (loadable)
 * - registry lacks it                 -> unknown (wrong name / hallucination)
 *
 * A null allowlist (readable config, unmanaged agent) NEVER yields
 * policy_denied: it falls through to owner_only/not_loaded/unknown. An
 * unreadable config resolves to an empty set before this function and therefore
 * yields policy_denied.
 */
/**
 * Pure classification: decide the case from a resolved allowlist + registry
 * presence + owner-only status. Extracted from the IO so it is directly
 * unit-testable.
 *
 * Order matters: policy_denied (not even in the role) outranks owner_only (in
 * the role but owner-gated), which outranks not_loaded/unknown.
 */
export function classifyNotFoundFromAllowlist(params: {
  allowlist: Set<string> | null;
  toolName: string;
  registryHasTool: boolean;
  /** The NAME is owner-only (dispatchable only in an owner session), per the
   *  runtime's one owner-only source. */
  ownerOnly?: boolean;
  /** The session's subagent tool policy denies this tool (`./subagent-policy.ts`). */
  subagentDenied?: boolean;
}): NotFoundClassification {
  const { allowlist, toolName, registryHasTool, ownerOnly, subagentDenied } = params;
  if ((allowlist && !allowlist.has(toolName)) || subagentDenied) {
    return { notFoundCase: "policy_denied" };
  }
  // Owner-only: in the role, but Player One strips it for a non-owner sender,
  // so it returns "not found" at dispatch. tools_load cannot attach it for a
  // non-owner -> terminal, do NOT loop on tools_load. Decided by the name
  // alone: an owner-only tool the catalogue does not list (whatsapp_login, an
  // extension's tool) is still owner-only, not "unknown".
  if (ownerOnly) {
    return { notFoundCase: "owner_only" };
  }
  return { notFoundCase: registryHasTool ? "not_loaded" : "unknown" };
}

export function classifyNotFound(params: {
  agentId: string;
  toolName: string;
  sessionKey?: string;
}): NotFoundClassification {
  const subagentDenied = resolveSubagentToolDenial(params.sessionKey)?.isDenied(params.toolName) ?? false;
  return classifyNotFoundFromAllowlist({
    allowlist: readAgentToolAllowlistSync(params.agentId),
    toolName: params.toolName,
    registryHasTool: !!getTool(params.toolName),
    ownerOnly: isOwnerOnlyToolName(params.toolName),
    subagentDenied,
  });
}

/**
 * The remedy phrase for a policy-denied tool. Per-agent policy is intentionally
 * operator-managed through one authority; no runtime agent may self-grant with
 * a generic config writer. Single source of truth keeps tools_load, search and
 * loop-stop guidance aligned.
 *
 * Lowercase phrase so it embeds in a sentence or a bullet. `toolLabel` may be a
 * single name or a comma-joined list.
 *
 * `heldInPlace` is the tool the agent holds in place of the one refused
 * (`teammateToolHeldInPlaceOf`): then there is nothing to ask the operator
 * for, and the remedy names the tool the agent has.
 */
export function policyDeniedRemedy(toolLabel: string, heldInPlace?: string): string {
  if (heldInPlace) {
    return heldInPlaceRemedy(heldInPlace);
  }
  return `ask the operator to add ${toolLabel} in Agents > Advanced > Tools, then retry -- do not try to self-grant or change tools.* with \`site_admin\``;
}

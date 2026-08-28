/**
 * Tools that no tool policy can grant, and why.
 *
 * These are boundaries, not permissions. `alsoAllow`, a role profile, and a
 * per-agent override all sit downstream of them, so adding one of these names
 * to a policy changes nothing. That is the decision; the defect was that the
 * decision was invisible (#515), and that `tools_load` did not know about it
 * and so reported a load for a tool it could never attach (#513).
 *
 * This module is the single owner of that fact for the plugin. Both the
 * advertisement gate (`resolveToolVisibility`) and the load gate (`tools_load`)
 * read it here so they cannot drift into telling an agent different stories.
 * The gateway keeps its own fail-closed dispatch gate in
 * `easyclaw/src/gateway/tools-invoke-http.ts`: that one is enforcement and
 * stays independent of anything the plugin decides to advertise.
 */

export type ToolHardExclusion = {
  /** Stable code for the caller's result payload. */
  code: "vault_admin_operator_only" | "vault_restricted_agent";
  /** Agent-facing sentence: what is true, and what will not change it. */
  reason: string;
};

export type ToolExclusionContext = {
  agentId: string;
  isSandbox: boolean;
};

const VAULT_TOOL = "oc_vault";
const VAULT_MANAGE_TOOL = "oc_vault_manage";

/**
 * The exclusion covering this tool for this agent, or undefined when the tool
 * is merely subject to ordinary policy.
 */
export function toolHardExclusion(
  name: string,
  context: ToolExclusionContext,
): ToolHardExclusion | undefined {
  if (name === VAULT_MANAGE_TOOL) {
    return {
      code: "vault_admin_operator_only",
      reason:
        "Vault administration runs only through the operator UI, never from an agent. No tool policy grants it and a policy change cannot help.",
    };
  }
  if (name === VAULT_TOOL && (context.isSandbox || context.agentId === "passthrough")) {
    return {
      code: "vault_restricted_agent",
      reason:
        "The vault tool is not available to a sandboxed or passthrough agent. No tool policy grants it and a policy change cannot help.",
    };
  }
  return undefined;
}

/** Convenience predicate for the advertisement gate, which needs no reason. */
export function isToolHardExcluded(name: string, context: ToolExclusionContext): boolean {
  return toolHardExclusion(name, context) !== undefined;
}

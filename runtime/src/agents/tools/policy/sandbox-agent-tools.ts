/**
 * The one place that materialises a SANDBOXED agent's tool config.
 *
 * Three writers persist this config -- the boot sweep (`resolveAgentTools` in
 * registry/provision-tool-policy.ts), `agent_create`, and the live dynamic-tool
 * reprovision -- and each used to restate the same three steps by hand. Two of
 * the three restatements were missing the jail union, and a jailed agent is
 * exactly as capable as the weakest writer that last touched it: a freshly
 * forged agent was registered with a 14-name `allow` that had no `call_say` and
 * no `sandbox_*` in it, so its own telephone tool answered `404 Tool not
 * available` and was never advertised, while every boot-swept agent had 19-21
 * names and worked. It is one function now.
 *
 * It lives in the tool layer rather than in provisioning so the tool layer can
 * call it without depending on the provisioning file.
 *
 * The three steps, in order:
 *
 *  1. `support` group ceiling. Non-negotiable, and no stored override can widen
 *     it: an operator must not be able to grow a customer-facing agent's
 *     surface through the tool config UI or site_admin.
 *  2. The exclusive top-level allow IS the jail allow. Player One's
 *     construction pipeline INTERSECTS the top-level allow (agentPolicy step)
 *     with the jail policy (the "sandbox tools.allow" step) -- see
 *     applyToolPolicyPipeline in runtime pi-tools.ts. Floor names missing from
 *     the top level (`sandbox_search`, `sandbox_skills_load`, `call_say` -- in
 *     SANDBOX_BUILTINS but not SUPPORT_TOOLS) would be stripped at
 *     construction even though the fail-closed invoke gate
 *     (`isToolReachableBySandboxAgent`) permits them. The other half was a
 *     union until 2026-10-20 and left every SUPPORT_TOOLS name on the top
 *     level of a jailed agent's config (`serve_file`, `save_memory`, and the
 *     three tools the operator ruled off the jail that day): dead while the
 *     jail step ran, live on any path that reads the top level alone, and in
 *     the persisted config a reviewer reads. So the support group is the
 *     template the jail allow and deny come from, and the jailed agent's own
 *     lists name the floor and nothing else.
 *  3. This agent's targeted dynamic `sandbox_` tools.
 */
import { listToolsForAgent } from "../dynamic/catalogue.js";
import { applyDynamicTools, resolveTools, type ResolvedToolConfig } from "./agent-groups.js";

/** Resolve the tool config a jailed agent is registered and re-provisioned with. */
export function resolveSandboxAgentTools(agentId: string): ResolvedToolConfig {
  const base = resolveTools("support");
  const jailAllow = base.sandbox?.tools?.allow ?? [];
  if (jailAllow.length > 0) {
    base.allow = Array.from(new Set(jailAllow)).toSorted();
  }
  return applyDynamicTools(base, listToolsForAgent(agentId, "support"));
}

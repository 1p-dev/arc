/**
 * An operator tool's name belongs to the package that claimed it
 * (agents/tools/policy/operator-tool-claims.ts), as a core tool's name belongs
 * to the core (#74, plugins/tool-shadowing.ts).
 *
 * The grant follows the name. For main, whose profile builds every tool, the
 * allowlist reader is the only gate, and it names a tool without saying who
 * built it; the turn filter and tools_load then take whichever built tool
 * carries that name. So no other tool may be built under a claimed name,
 * whether or not the claimant's own factory built one in this run: a factory
 * may answer the registry probe and build nothing for a real run (the
 * probe-aware pattern oc_vault_manage uses), and a tenant copy must not fill
 * the gap.
 *
 * Two places hold the rule. resolvePluginTools asks mayBuildUnderName as it
 * builds each plugin tool. dropToolsTakingOperatorNames runs over a run's whole
 * tool list, which also holds the tools built outside the plugin registry (a
 * channel's agent tools, the coding tools, the renamed `oc_*` tools): another
 * plugin's copy is dropped there as well, and a core tool under a claimed name
 * keeps the name (#74) and withdraws the claim.
 *
 * Names are compared as the policy layers read them (normalizeToolName), so an
 * `oc_` or capitalised spelling cannot pass for a claimed name.
 */

import { normalizeToolName } from "../../agents/tool-policy-shared.js";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import {
  hasOperatorToolClaims,
  operatorToolClaim,
  refuseOperatorToolName,
} from "../../agents/tools/policy/operator-tool-claims.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import { getPluginToolMeta } from "../tool-provenance.js";
import { CORE_TOOLS_PROVENANCE_ID } from "../tool-shadowing.js";
import { OPERATOR_EXTENSION_EVENTS } from "./state.js";

/** Who registered a plugin tool, as far as the rule reads it. */
type PluginBuilder = { pluginId: string; operatorExtension?: true };

const reported = new Set<string>();

function logger() {
  return createTaggedLogger(createSubsystemLogger("plugins/operator-extensions"), "operator-extensions");
}

function once(key: string, write: () => void): void {
  if (!reported.has(key)) {
    reported.add(key);
    write();
  }
}

/** The operator package that claimed the name a policy reads `name` as, if any. */
export function operatorToolClaimant(name: string): string | undefined {
  return hasOperatorToolClaims() ? operatorToolClaim(normalizeToolName(name))?.packageId : undefined;
}

/** Whether a plugin registration may build a tool under `name`: always, unless another package's claim holds it. */
export function mayBuildUnderName(name: string, builder: PluginBuilder): boolean {
  const claimant = operatorToolClaimant(name);
  return claimant === undefined || (builder.operatorExtension === true && builder.pluginId === claimant);
}

function pluginBuilderOf(tool: AnyAgentTool): PluginBuilder | undefined {
  const meta = getPluginToolMeta(tool);
  return meta && meta.pluginId !== CORE_TOOLS_PROVENANCE_ID ? meta : undefined;
}

/**
 * A core tool holds a claimed name (#74): withdraw the claim.
 *
 * The cost, accepted: claims are process-wide and every live session's
 * allowlist and construction read them on each turn, so the operator tool
 * leaves every session's tool list at its next turn, one prompt-cache miss
 * per session that had it. Claims are rebuilt at boot, so the grant comes back
 * after a restart and the first run that builds the core tool withdraws it
 * again: once per process. The record-time check
 * (operator-extensions/tools.ts) and tool_create's refusal of a claimed name
 * leave only a tool that boot cannot see, a channel's agent tool, to reach
 * this. The alternative, keeping the claim, hands main the core tool through
 * the grant.
 */
function withdrawClaimHeldByCore(name: string, claimant: string): void {
  refuseOperatorToolName(normalizeToolName(name));
  once(`core:${name}`, () =>
    logger().warn(
      {
        evt: OPERATOR_EXTENSION_EVENTS.toolRefused,
        id: claimant,
        tool: name,
        reason: "a core tool built in a run holds this name (#74); the grant is withdrawn until the gateway restarts",
      },
      "operator tool refused",
    ),
  );
}

/**
 * Hold the rule over a run's whole tool list: a core tool under a claimed name
 * withdraws the claim, and a plugin tool under a name another package claimed
 * is dropped. Logged once per name and plugin.
 */
export function dropToolsTakingOperatorNames(tools: AnyAgentTool[]): AnyAgentTool[] {
  if (!hasOperatorToolClaims()) {
    return tools;
  }
  for (const tool of tools) {
    const claimant = pluginBuilderOf(tool) ? undefined : operatorToolClaimant(tool.name);
    if (claimant !== undefined) {
      withdrawClaimHeldByCore(tool.name, claimant);
    }
  }
  return tools.filter((tool) => {
    const builder = pluginBuilderOf(tool);
    if (!builder || mayBuildUnderName(tool.name, builder)) {
      return true;
    }
    once(`plugin:${builder.pluginId}:${tool.name}`, () =>
      createSubsystemLogger("plugins").error(
        `plugin tool name conflict (${builder.pluginId}): ${tool.name} is an operator package's tool; the plugin's copy is refused`,
      ),
    );
    return false;
  });
}

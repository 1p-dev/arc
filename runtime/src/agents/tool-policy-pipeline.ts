import { filterToolsByPolicy } from "./pi-tools.policy.js";
import type { AnyAgentTool } from "./pi-tools.types.js";
import {
  buildPluginToolGroups,
  expandPolicyWithPluginGroups,
  normalizeToolName,
  stripPluginOnlyAllowlist,
  type ToolPolicyLike,
} from "./tool-policy.js";

export type ToolPolicyPipelineStep = {
  policy: ToolPolicyLike | undefined;
  label: string;
  stripPluginOnlyAllowlist?: boolean;
};

export function buildDefaultToolPolicyPipelineSteps(params: {
  profilePolicy?: ToolPolicyLike;
  profile?: string;
  providerProfilePolicy?: ToolPolicyLike;
  providerProfile?: string;
  globalPolicy?: ToolPolicyLike;
  globalProviderPolicy?: ToolPolicyLike;
  agentPolicy?: ToolPolicyLike;
  agentProviderPolicy?: ToolPolicyLike;
  groupPolicy?: ToolPolicyLike;
  agentId?: string;
}): ToolPolicyPipelineStep[] {
  const agentId = params.agentId?.trim();
  const profile = params.profile?.trim();
  const providerProfile = params.providerProfile?.trim();
  return [
    {
      policy: params.profilePolicy,
      label: profile ? `tools.profile (${profile})` : "tools.profile",
      stripPluginOnlyAllowlist: true,
    },
    {
      policy: params.providerProfilePolicy,
      label: providerProfile ? `tools.byProvider.profile (${providerProfile})` : "tools.byProvider.profile",
      stripPluginOnlyAllowlist: true,
    },
    { policy: params.globalPolicy, label: "tools.allow", stripPluginOnlyAllowlist: true },
    {
      policy: params.globalProviderPolicy,
      label: "tools.byProvider.allow",
      stripPluginOnlyAllowlist: true,
    },
    {
      policy: params.agentPolicy,
      label: agentId ? `agents.${agentId}.tools.allow` : "agent tools.allow",
      stripPluginOnlyAllowlist: true,
    },
    {
      policy: params.agentProviderPolicy,
      label: agentId ? `agents.${agentId}.tools.byProvider.allow` : "agent tools.byProvider.allow",
      stripPluginOnlyAllowlist: true,
    },
    { policy: params.groupPolicy, label: "group tools.allow", stripPluginOnlyAllowlist: true },
  ];
}

export function applyToolPolicyPipeline(params: {
  tools: AnyAgentTool[];
  toolMeta: (tool: AnyAgentTool) => { pluginId: string } | undefined;
  warn: (message: string) => void;
  steps: ToolPolicyPipelineStep[];
  /**
   * Tool names that are runtime invariants for this agent. They are restored
   * after every policy intersection, but only if construction produced them.
   */
  protectedToolNames?: readonly string[];
}): AnyAgentTool[] {
  const coreToolNames = new Set(
    params.tools
      .filter((tool) => !params.toolMeta(tool))
      .map((tool) => normalizeToolName(tool.name))
      .filter(Boolean),
  );

  const pluginGroups = buildPluginToolGroups({
    tools: params.tools,
    toolMeta: params.toolMeta,
  });

  let filtered = params.tools;
  for (const step of params.steps) {
    if (!step.policy) {
      continue;
    }

    let policy: ToolPolicyLike | undefined = step.policy;
    if (step.stripPluginOnlyAllowlist) {
      const resolved = stripPluginOnlyAllowlist(policy, pluginGroups, coreToolNames);
      if (resolved.unknownAllowlist.length > 0) {
        const entries = resolved.unknownAllowlist.join(", ");
        const suffix = describeUnknownAllowlistSuffix(resolved.strippedAllowlist);
        params.warn(`tools: ${step.label} allowlist contains unknown entries (${entries}). ${suffix}`);
      }
      policy = resolved.policy;
    }

    const expanded = expandPolicyWithPluginGroups(policy, pluginGroups);
    filtered = expanded ? filterToolsByPolicy(filtered, expanded) : filtered;
  }

  // A protected name never creates a tool or bypasses owner/provider gates:
  // it only prevents an ordinary agent's policy intersections from dropping
  // an already-constructed runtime invariant. Preserve original order so this
  // floor does not disturb the stable tool prefix used for prompt caching.
  const protectedNames = new Set((params.protectedToolNames ?? []).map(normalizeToolName).filter(Boolean));
  if (protectedNames.size > 0) {
    const retainedNames = new Set(filtered.map((tool) => normalizeToolName(tool.name)));
    filtered = params.tools.filter((tool) => {
      const name = normalizeToolName(tool.name);
      return retainedNames.has(name) || protectedNames.has(name);
    });
  }
  return filtered;
}

/**
 * The warning is where an operator meets a stale policy entry, so it names the
 * way out. Before #658 it said the entry matched nothing and stopped there, and
 * a name left behind by a tool rename had to be deleted agent by agent in the
 * Tools panel; the action removes it from every agent at once, after a preview.
 */
function describeUnknownAllowlistSuffix(strippedAllowlist: boolean): string {
  const preface = strippedAllowlist ? "Ignoring allowlist so core tools remain available." : "";
  const detail =
    "These entries won't match any tool unless the plugin is enabled. " +
    "To take a name left behind by a tool rename out of every agent at once, " +
    "use Agents > Tools > Remove a stale tool name " +
    "(agent.tools.staleName.preview, then agent.tools.staleName.remove).";
  return preface ? `${preface} ${detail}` : detail;
}

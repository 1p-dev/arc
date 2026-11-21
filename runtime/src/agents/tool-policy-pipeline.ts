import { filterToolsByPolicy } from "./pi-tools.policy.js";
import type { AnyAgentTool } from "./pi-tools.types.js";
import {
  buildPluginToolGroups,
  expandPolicyWithPluginGroups,
  normalizeToolName,
  stripPluginOnlyAllowlist,
  type AllowlistEntryVerdict,
  type ToolPolicyLike,
  type UnmatchedAllowlistEntry,
} from "./tool-policy.js";
import { listTools } from "./tools/registry/catalog.js";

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
  /**
   * True when this construction removed owner-only tools because the run's
   * sender is not the owner -- `applyOwnerOnlyToolPolicy(tools, false)` ran
   * before this pipeline. It only sharpens the warning: without it an
   * owner-only name reads as `registered`, which is still "not stale".
   */
  ownerOnlyToolsDropped?: boolean;
  /**
   * True for a caller that is never the owner, so every owner-only name in an allowlist is absent by design and the
   * line saying so would repeat on every call: a coding harness's session MCP (`gateway/agent-tool-door.ts`), which
   * builds its tools at every request (host.example.com, 21 Nov 2026: two such lines per harness turn). The other verdicts
   * are still said.
   */
  ownerOnlyExpected?: boolean;
  /** Test seam for the tool catalogue. Production reads the real one. */
  registeredToolNames?: () => Iterable<string>;
}): AnyAgentTool[] {
  // The catalogue -- the built-in mirror plus every tool the boot probe
  // recorded -- is the authority `agent.tools.staleName.preview` classifies
  // against. The warning reads the same one so the two cannot disagree about
  // whether a name is dead: they did, and an operator was sent to a removal
  // action guaranteed to skip (tenant-1a2b3c4e, 2026-09-04). Lazy and memoised:
  // most constructions never have an unmatched entry, and this is per turn.
  let registeredNames: ReadonlySet<string> | null = null;
  const resolveRegisteredNames = (): ReadonlySet<string> =>
    (registeredNames ??= new Set(
      Array.from(params.registeredToolNames?.() ?? listTools().map((tool) => tool.name), normalizeToolName).filter(
        Boolean,
      ),
    ));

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
      const resolved = stripPluginOnlyAllowlist(policy, pluginGroups, coreToolNames, {
        registeredToolNames: resolveRegisteredNames,
        ownerOnlyToolsDropped: params.ownerOnlyToolsDropped,
      });
      const unmatched = params.ownerOnlyExpected
        ? resolved.unmatchedAllowlist.filter((entry) => entry.verdict !== "owner-only")
        : resolved.unmatchedAllowlist;
      for (const message of describeUnmatchedAllowlist(step.label, unmatched, resolved.strippedAllowlist)) {
        params.warn(message);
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
 * The warning is where an operator meets a policy entry that matched nothing,
 * so it has to say which kind it is and only then where the way out is.
 *
 * Before #658 it said the entry matched nothing and stopped there, and a name
 * left behind by a tool rename had to be deleted agent by agent in the Tools
 * panel; the action removes it from every agent at once, after a preview. #658
 * named the action but kept one message for every case, so a REGISTERED name
 * absent from this construction was called "unknown" and sent to a remover
 * that skips it by design (`skipped: group-template`). One message per verdict
 * now, and only the stale one names the remover.
 */
function describeUnmatchedAllowlist(
  label: string,
  entries: readonly UnmatchedAllowlistEntry[],
  strippedAllowlist: boolean,
): string[] {
  if (entries.length === 0) {
    return [];
  }
  const named = (verdict: AllowlistEntryVerdict) =>
    entries
      .filter((entry) => entry.verdict === verdict)
      .map((entry) => entry.name)
      .join(", ");
  const parts: Array<{ head: string; detail: string }> = [];
  const unknown = named("unknown");
  if (unknown) {
    parts.push({
      head: `tools: ${label} allowlist contains unknown entries (${unknown}).`,
      detail:
        "Nothing in this runtime registers them. " +
        "To take a name left behind by a tool rename out of every agent at once, " +
        "use Agents > Tools > Remove a stale tool name " +
        "(agent.tools.staleName.preview, then agent.tools.staleName.remove).",
    });
  }
  const ownerOnly = named("owner-only");
  if (ownerOnly) {
    parts.push({
      head: `tools: ${label} allowlist names owner-only tools not built for this run (${ownerOnly}).`,
      detail:
        "They are registered and were stripped because this run's sender is not the owner; " +
        "they are back in an owner session. Nothing to remove.",
    });
  }
  const registered = named("registered");
  if (registered) {
    parts.push({
      head: `tools: ${label} allowlist names registered tools this runtime did not build (${registered}).`,
      detail:
        "A tool is absent here when its plugin is disabled or a gate refused it: " +
        "enable the plugin, or take the name out of the group template. " +
        "They are not stale, and the stale-name remover will not remove them.",
    });
  }
  // The preface is about the step's policy, not about one class of entry, so
  // it rides the first message and keeps the place it held before the split.
  return parts.map(
    (part, index) =>
      `${part.head} ${index === 0 && strippedAllowlist ? "Ignoring allowlist so core tools remain available. " : ""}${part.detail}`,
  );
}

import { isKnownCoreToolId } from "./tool-catalog.js";
import { expandToolGroups, normalizeToolList, normalizeToolName } from "./tool-policy-shared.js";
import type { AnyAgentTool } from "./tools/common.js";
export {
  expandToolGroups,
  normalizeToolList,
  normalizeToolName,
  resolveToolProfilePolicy,
  TOOL_GROUPS,
} from "./tool-policy-shared.js";
export type { ToolProfileId } from "./tool-policy-shared.js";

// Keep tool-policy browser-safe: do not import tools/common at runtime.
function wrapOwnerOnlyToolExecution(tool: AnyAgentTool, senderIsOwner: boolean): AnyAgentTool {
  if (tool.ownerOnly !== true || senderIsOwner || !tool.execute) {
    return tool;
  }
  return {
    ...tool,
    execute: async () => {
      throw new Error("Tool restricted to owner senders.");
    },
  };
}

// The name-level owner-only set is tools/policy/owner-only.ts (one owner,
// shared with the plugin's tools_load and the not-found classifier through
// the tool-policy seam); re-exported here for the existing importers. A
// tool's own `ownerOnly: true` is its declaration, and this site, which
// already reads it, teaches the name set so every name-level reader answers
// the same for a tool flagged only at construction.
import { isOwnerOnlyToolName, teachOwnerOnlyToolName } from "./tools/policy/owner-only.js";
export { isOwnerOnlyToolName };

function isOwnerOnlyTool(tool: AnyAgentTool) {
  if (tool.ownerOnly === true) {
    teachOwnerOnlyToolName(tool.name);
    return true;
  }
  return isOwnerOnlyToolName(tool.name);
}

export function applyOwnerOnlyToolPolicy(tools: AnyAgentTool[], senderIsOwner: boolean) {
  const withGuard = tools.map((tool) => {
    if (!isOwnerOnlyTool(tool)) {
      return tool;
    }
    return wrapOwnerOnlyToolExecution(tool, senderIsOwner);
  });
  if (senderIsOwner) {
    return withGuard;
  }
  return withGuard.filter((tool) => !isOwnerOnlyTool(tool));
}

export type ToolPolicyLike = {
  allow?: string[];
  deny?: string[];
};

export type PluginToolGroups = {
  all: string[];
  byPlugin: Map<string, string[]>;
};

/**
 * Why an allowlist entry matched nothing in the tool set this construction
 * produced. Only `unknown` is the stale case the removal action is for.
 *
 * The distinction exists because it was got wrong: an allowlist naming
 * `connections`, `channel_pairing` or `fold_indexing` was reported as
 * "unknown entries" on two tenants (2026-08-08 on one, 2026-09-04 on
 * ai.host.example.com) and read both times as a config fault. All three are
 * registered owner-only tools, and `applyOwnerOnlyToolPolicy` had removed
 * them for a non-owner sender before the policy pipeline ever saw the set.
 */
export type AllowlistEntryVerdict =
  /** Registered and owner-only, dropped because this sender is not the owner. */
  | "owner-only"
  /** Registered by this runtime, absent from THIS construction: a plugin that
   *  is off, or a per-agent or per-run gate. Not stale, and not removable. */
  | "registered"
  /** Nothing in this runtime registers the name. The stale case. */
  | "unknown";

export type UnmatchedAllowlistEntry = {
  name: string;
  verdict: AllowlistEntryVerdict;
};

/**
 * How to tell the three apart. Both fields are optional and both default to
 * the least specific answer, which is why a caller that omits them degrades a
 * message rather than misdirecting an operator: `registered` and `owner-only`
 * both say "not stale, do not remove", so the only thing lost is the reason.
 */
export type AllowlistClassificationInput = {
  /** Every tool name this runtime registers, however it is gated -- the tool
   *  catalogue. Resolved lazily: the common step has no unmatched entry at
   *  all, and this runs on every agent construction. */
  registeredToolNames?: () => ReadonlySet<string>;
  /** True when this construction removed owner-only tools because the run's
   *  sender is not the owner (`applyOwnerOnlyToolPolicy` ran with false). */
  ownerOnlyToolsDropped?: boolean;
};

export type AllowlistResolution = {
  policy: ToolPolicyLike | undefined;
  /** Every entry the constructed tool set did not answer, with why. */
  unmatchedAllowlist: UnmatchedAllowlistEntry[];
  /** The `unknown` subset of `unmatchedAllowlist`: names nothing registers. */
  unknownAllowlist: string[];
  strippedAllowlist: boolean;
};

export function collectExplicitAllowlist(policies: Array<ToolPolicyLike | undefined>): string[] {
  const entries: string[] = [];
  for (const policy of policies) {
    if (!policy?.allow) {
      continue;
    }
    for (const value of policy.allow) {
      if (typeof value !== "string") {
        continue;
      }
      const trimmed = value.trim();
      if (trimmed) {
        entries.push(trimmed);
      }
    }
  }
  return entries;
}

export function buildPluginToolGroups<T extends { name: string }>(params: {
  tools: T[];
  toolMeta: (tool: T) => { pluginId: string } | undefined;
}): PluginToolGroups {
  const all: string[] = [];
  const byPlugin = new Map<string, string[]>();
  for (const tool of params.tools) {
    const meta = params.toolMeta(tool);
    if (!meta) {
      continue;
    }
    const name = normalizeToolName(tool.name);
    all.push(name);
    const pluginId = meta.pluginId.toLowerCase();
    const list = byPlugin.get(pluginId) ?? [];
    list.push(name);
    byPlugin.set(pluginId, list);
  }
  return { all, byPlugin };
}

export function expandPluginGroups(list: string[] | undefined, groups: PluginToolGroups): string[] | undefined {
  if (!list || list.length === 0) {
    return list;
  }
  const expanded: string[] = [];
  for (const entry of list) {
    const normalized = normalizeToolName(entry);
    if (normalized === "group:plugins") {
      if (groups.all.length > 0) {
        expanded.push(...groups.all);
      } else {
        expanded.push(normalized);
      }
      continue;
    }
    const tools = groups.byPlugin.get(normalized);
    if (tools && tools.length > 0) {
      expanded.push(...tools);
      continue;
    }
    expanded.push(normalized);
  }
  return Array.from(new Set(expanded));
}

export function expandPolicyWithPluginGroups(
  policy: ToolPolicyLike | undefined,
  groups: PluginToolGroups,
): ToolPolicyLike | undefined {
  if (!policy) {
    return undefined;
  }
  return {
    allow: expandPluginGroups(policy.allow, groups),
    deny: expandPluginGroups(policy.deny, groups),
  };
}

export function stripPluginOnlyAllowlist(
  policy: ToolPolicyLike | undefined,
  groups: PluginToolGroups,
  coreTools: Set<string>,
  classification: AllowlistClassificationInput = {},
): AllowlistResolution {
  if (!policy?.allow || policy.allow.length === 0) {
    return { policy, unmatchedAllowlist: [], unknownAllowlist: [], strippedAllowlist: false };
  }
  const normalized = normalizeToolList(policy.allow);
  if (normalized.length === 0) {
    return { policy, unmatchedAllowlist: [], unknownAllowlist: [], strippedAllowlist: false };
  }
  const pluginIds = new Set(groups.byPlugin.keys());
  const pluginTools = new Set(groups.all);
  const unmatched: UnmatchedAllowlistEntry[] = [];
  let registeredNames: ReadonlySet<string> | null = null;
  const isRegistered = (entry: string): boolean => {
    registeredNames ??= classification.registeredToolNames?.() ?? new Set<string>();
    return registeredNames.has(entry);
  };
  let hasCoreEntry = false;
  for (const entry of normalized) {
    if (entry === "*") {
      hasCoreEntry = true;
      continue;
    }
    const isPluginEntry = entry === "group:plugins" || pluginIds.has(entry) || pluginTools.has(entry);
    const expanded = expandToolGroups([entry]);
    // Policies are portable capability declarations. A shipped core tool can be
    // absent from this particular runtime after provider, model, authorization,
    // or config gates, but it must still keep an explicit allowlist restrictive.
    const isCoreEntry = expanded.some((tool) => coreTools.has(tool) || isKnownCoreToolId(tool));
    if (isCoreEntry) {
      hasCoreEntry = true;
    }
    if (!isCoreEntry && !isPluginEntry) {
      // Classify at the source rather than calling every one of these
      // "unknown": a registered name is not stale, and the removal action
      // (agent.tools.staleName.remove) skips a template-granted one by design,
      // so pointing an operator at it for these leaves the warning firing with
      // no explanation.
      const registered = isRegistered(entry);
      const verdict: AllowlistEntryVerdict = !registered
        ? "unknown"
        : classification.ownerOnlyToolsDropped && isOwnerOnlyToolName(entry)
          ? "owner-only"
          : "registered";
      unmatched.push({ name: entry, verdict });
    }
  }
  const strippedAllowlist = !hasCoreEntry;
  // When an allowlist contains only plugin tools, we strip it to avoid accidentally
  // disabling core tools. Users who want additive behavior should prefer `tools.alsoAllow`.
  if (strippedAllowlist) {
    // Note: logging happens in the caller (pi-tools/tools-invoke) after this function returns.
    // We keep this note here for future maintainers.
  }
  const seen = new Set<string>();
  const unmatchedAllowlist = unmatched.filter((entry) => {
    if (seen.has(entry.name)) {
      return false;
    }
    seen.add(entry.name);
    return true;
  });
  return {
    policy: strippedAllowlist ? { ...policy, allow: undefined } : policy,
    unmatchedAllowlist,
    unknownAllowlist: unmatchedAllowlist.filter((e) => e.verdict === "unknown").map((e) => e.name),
    strippedAllowlist,
  };
}

export function mergeAlsoAllowPolicy<TPolicy extends { allow?: string[] }>(
  policy: TPolicy | undefined,
  alsoAllow?: string[],
): TPolicy | undefined {
  if (!policy?.allow || !Array.isArray(alsoAllow) || alsoAllow.length === 0) {
    return policy;
  }
  return { ...policy, allow: Array.from(new Set([...policy.allow, ...alsoAllow])) };
}

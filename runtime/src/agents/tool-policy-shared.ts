import { normalizeLegacyToolGroup } from "../canon/legacy-names.js";
import { CORE_TOOL_GROUPS, resolveCoreToolProfilePolicy, type ToolProfileId } from "./tool-catalog.js";

type ToolProfilePolicy = {
  allow?: string[];
  deny?: string[];
};

const TOOL_NAME_ALIASES: Record<string, string> = {
  bash: "exec",
  "apply-patch": "apply_patch",
  // The judge tool became decide (operator, 2026-11-09): saved allow and deny lists and
  // old calls under the former name reach the same tool.
  judge: "decide",
};

export const TOOL_GROUPS: Record<string, string[]> = { ...CORE_TOOL_GROUPS };

export function normalizeToolName(name: string) {
  const normalized = name.trim().toLowerCase();
  const unprefixed = normalized.startsWith("oc_") ? normalized.slice(3) : normalized;
  return TOOL_NAME_ALIASES[unprefixed] ?? unprefixed;
}

export function normalizeToolList(list?: string[]) {
  if (!list) {
    return [];
  }
  return list.map(normalizeToolName).filter(Boolean);
}

export function expandToolGroups(list?: string[]) {
  const normalized = normalizeToolList(list);
  const expanded: string[] = [];
  for (const value of normalized) {
    // An older config or tool override names the core group by its old name (`LEGACY_TOOL_GROUPS`, ruling 45).
    const group = TOOL_GROUPS[normalizeLegacyToolGroup(value)];
    if (group) {
      expanded.push(...group);
      continue;
    }
    expanded.push(value);
  }
  return Array.from(new Set(expanded));
}

export function resolveToolProfilePolicy(profile?: string): ToolProfilePolicy | undefined {
  return resolveCoreToolProfilePolicy(profile);
}

export type { ToolProfileId };

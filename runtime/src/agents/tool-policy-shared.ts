import { normalizeLegacyToolGroup } from "../canon/legacy-names.js";
import { CORE_TOOL_GROUPS, resolveCoreToolProfilePolicy, type ToolProfileId } from "./tool-catalog.js";
import { RENAMED_TOOL_ALIASES } from "./tools/policy/stale-tool-name.js";

type ToolProfilePolicy = {
  allow?: string[];
  deny?: string[];
};

/**
 * Every other spelling a policy entry or a call may use for a tool, and the
 * tool's name. The retired names of finished renames (`judge` became `decide`
 * on 2026-11-09, `host_site` became `hosting`) are owned by
 * `RENAMED_TOOL_ALIASES` and folded in here, so a saved allow or deny list and
 * an old call under the former name reach the same tool, and a rename can
 * never widen a deny (2026-11-17: `host_site` was missing here, so a deny of it
 * stopped denying `hosting`).
 */
export const TOOL_NAME_ALIASES: Readonly<Record<string, string>> = {
  bash: "exec",
  "apply-patch": "apply_patch",
  ...RENAMED_TOOL_ALIASES,
};

export const TOOL_GROUPS: Record<string, string[]> = { ...CORE_TOOL_GROUPS };

/** The tool another spelling names, by an own-key lookup: `constructor` is not a spelling of `Object`. */
function aliasedToolName(key: string): string | undefined {
  return Object.hasOwn(TOOL_NAME_ALIASES, key) ? TOOL_NAME_ALIASES[key] : undefined;
}

export function normalizeToolName(name: string) {
  const normalized = name.trim().toLowerCase();
  const unprefixed = normalized.startsWith("oc_") ? normalized.slice(3) : normalized;
  return aliasedToolName(unprefixed) ?? unprefixed;
}

/**
 * A policy entry as the name of the tool it means now: another spelling
 * (`TOOL_NAME_ALIASES`) becomes the tool's name, and anything else comes back
 * as written. Unlike `normalizeToolName` it keeps the `oc_` prefix, so the
 * result compares with registered spellings, which is how the group merge and
 * the allowlist reader compare names.
 */
export function currentToolName(name: string): string {
  return aliasedToolName(name.trim().toLowerCase()) ?? name;
}

/** A policy list with every entry as `currentToolName` spells it, without duplicates, in order. */
export function currentToolNames(list: readonly string[]): string[] {
  return Array.from(new Set(list.map(currentToolName)));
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

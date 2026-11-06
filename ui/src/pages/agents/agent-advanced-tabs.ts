/**
 * The sub-tabs under Advanced on the agent page, and their paths.
 *
 * Permissions comes first and is the default at the bare `/agents/<id>/advanced`
 * path (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 5); the
 * approval card's "Change what Nova can run" link names it explicitly
 * (`permissionTabPath` in lib/permissionModes), and both land on it. Engram
 * shows Models only, so its bare path stays Models.
 */

export type AdvancedSubTab = "permissions" | "models" | "voice" | "tools" | "prompt" | "memory" | "dangerous";

export const ADVANCED_SUB_TABS: ReadonlyArray<{ key: AdvancedSubTab; label: string }> = [
  { key: "permissions", label: "Permissions" },
  { key: "models", label: "Models" },
  { key: "voice", label: "Voice" },
  { key: "tools", label: "Tools" },
  { key: "prompt", label: "Prompt" },
  { key: "memory", label: "Memory" },
  { key: "dangerous", label: "Dangerous" },
];

export const DEFAULT_ADVANCED_SUB_TAB: AdvancedSubTab = "permissions";

/** The sub-tab a path segment names; the default for none or one this page does not have. */
export function advancedSubTabFromPath(segment: string | null | undefined, reserved: boolean): AdvancedSubTab {
  if (reserved) return "models";
  return ADVANCED_SUB_TABS.find((tab) => tab.key === segment)?.key ?? DEFAULT_ADVANCED_SUB_TAB;
}

/** Where a sub-tab lives: the default at the bare path, every other one under it. */
export function advancedSubTabPath(agentId: string, tab: AdvancedSubTab, reserved = false): string {
  const base = `/agents/${agentId}/advanced`;
  const bare = reserved ? "models" : DEFAULT_ADVANCED_SUB_TAB;
  return tab === bare ? base : `${base}/${tab}`;
}

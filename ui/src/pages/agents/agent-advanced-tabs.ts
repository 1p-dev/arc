/**
 * The sections under Advanced on the agent page, and their paths: what the
 * operator rarely needs, the tools the agent may call, its captured prompt and
 * the danger zone. Permissions, Models, Voice and Memory moved to Settings
 * (agent-settings-tabs.ts; operator, 2026-11-11). Tools is the default at the
 * bare `/agents/<id>/advanced` path.
 */

export type AdvancedSubTab = "tools" | "prompt" | "dangerous";

export const ADVANCED_SUB_TABS: ReadonlyArray<{ key: AdvancedSubTab; label: string }> = [
  { key: "tools", label: "Tools" },
  { key: "prompt", label: "Prompt" },
  { key: "dangerous", label: "Dangerous" },
];

export const DEFAULT_ADVANCED_SUB_TAB: AdvancedSubTab = "tools";

/** The section a path segment names; the default for none or one this tab does not have. */
export function advancedSubTabFromPath(segment: string | null | undefined): AdvancedSubTab {
  return ADVANCED_SUB_TABS.find((tab) => tab.key === segment)?.key ?? DEFAULT_ADVANCED_SUB_TAB;
}

/** Where a section lives: the default at the bare path, every other one under it. */
export function advancedSubTabPath(agentId: string, tab: AdvancedSubTab): string {
  const base = `/agents/${agentId}/advanced`;
  return tab === DEFAULT_ADVANCED_SUB_TAB ? base : `${base}/${tab}`;
}

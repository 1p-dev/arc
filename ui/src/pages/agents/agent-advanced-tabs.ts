/**
 * The sections under Advanced on the agent page, and their paths: what the
 * operator rarely needs, the tools the agent may call, its captured prompt and
 * the danger zone. Permissions, Models, Voice and Memory moved to Settings
 * (agent-settings-tabs.ts; operator, 2026-11-11). Tools is the default at the
 * bare `/agents/<id>/advanced` path.
 *
 * A harness agent has Tools and Dangerous: its harness builds its own prompt, so
 * there is none to inspect, and its Tools are the MCP servers it may use.
 */

export type AdvancedSubTab = "tools" | "prompt" | "dangerous";

export const ADVANCED_SUB_TABS: ReadonlyArray<{ key: AdvancedSubTab; label: string }> = [
  { key: "tools", label: "Tools" },
  { key: "prompt", label: "Prompt" },
  { key: "dangerous", label: "Dangerous" },
];

export const DEFAULT_ADVANCED_SUB_TAB: AdvancedSubTab = "tools";

/** A kind of agent's Advanced sections, in order, and the one its bare path opens. */
export type AdvancedSections = {
  tabs: ReadonlyArray<{ key: AdvancedSubTab; label: string }>;
  fallback: AdvancedSubTab;
};

export const ORDINARY_ADVANCED_SECTIONS: AdvancedSections = {
  tabs: ADVANCED_SUB_TABS,
  fallback: DEFAULT_ADVANCED_SUB_TAB,
};

export const HARNESS_ADVANCED_SECTIONS: AdvancedSections = {
  tabs: ADVANCED_SUB_TABS.filter((tab) => tab.key !== "prompt"),
  fallback: DEFAULT_ADVANCED_SUB_TAB,
};

/** The section a path segment names; the default for none or one this kind does not have. */
export function advancedSubTabFromPath(
  segment: string | null | undefined,
  sections: AdvancedSections = ORDINARY_ADVANCED_SECTIONS,
): AdvancedSubTab {
  return sections.tabs.find((tab) => tab.key === segment)?.key ?? sections.fallback;
}

/** Where a section lives: the default at the bare path, every other one under it. */
export function advancedSubTabPath(agentId: string, tab: AdvancedSubTab): string {
  const base = `/agents/${agentId}/advanced`;
  return tab === DEFAULT_ADVANCED_SUB_TAB ? base : `${base}/${tab}`;
}

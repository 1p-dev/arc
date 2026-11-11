/**
 * The sections under Settings on the agent page, and their paths: what the
 * agent may run, its models, its voice and its memory, moved out of Advanced
 * because the operator reaches for them often (operator, 2026-11-11).
 *
 * Permissions comes first and is the default at the bare `/agents/<id>/settings`
 * path (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 5); the
 * approval card's "Change what Nova can run" link names it explicitly
 * (`permissionTabPath` in lib/permissionModes), and both land on it. Engram
 * shows Models only, so its bare path stays Models.
 */

export type SettingsSubTab = "permissions" | "models" | "voice" | "memory";

export const SETTINGS_SUB_TABS: ReadonlyArray<{ key: SettingsSubTab; label: string }> = [
  { key: "permissions", label: "Permissions" },
  { key: "models", label: "Models" },
  { key: "voice", label: "Voice" },
  { key: "memory", label: "Memory" },
];

export const DEFAULT_SETTINGS_SUB_TAB: SettingsSubTab = "permissions";

/** The section a path segment names; the default for none or one this tab does not have. */
export function settingsSubTabFromPath(segment: string | null | undefined, reserved: boolean): SettingsSubTab {
  if (reserved) return "models";
  return SETTINGS_SUB_TABS.find((tab) => tab.key === segment)?.key ?? DEFAULT_SETTINGS_SUB_TAB;
}

/** Where a section lives: the default at the bare path, every other one under it. */
export function settingsSubTabPath(agentId: string, tab: SettingsSubTab, reserved = false): string {
  const base = `/agents/${agentId}/settings`;
  const bare = reserved ? "models" : DEFAULT_SETTINGS_SUB_TAB;
  return tab === bare ? base : `${base}/${tab}`;
}

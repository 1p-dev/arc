/**
 * The sections under Settings on the agent page, and their paths: what the
 * agent may run, its models, its voice and its memory, moved out of Advanced
 * because the operator reaches for them often (operator, 2026-11-11).
 *
 * Which sections a page has depends on the kind of agent, and each kind's list
 * and default are one value here (`SettingsSections`), so the page, the hook that
 * reads the URL and the paths all take the same one:
 *
 * - An ordinary agent: Permissions, Models, Voice, Memory, opening on Permissions
 *   (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 5);
 *   the approval card's "Change what Nova can run" link names it explicitly
 *   (`permissionTabPath` in lib/permissionModes), and both land on it.
 * - A harness agent (one whose chats run on a coding harness): Model, Computer,
 *   Memory, opening on Model. Its Model is `/settings/models`, the address Models
 *   has always had; Computer is the only new path. It has no Permissions, since
 *   its harness approves its own requests, and no Voice.
 * - Engram shows Models only, so its bare path stays Models.
 */

export type SettingsSubTab = "permissions" | "models" | "computer" | "voice" | "memory";

/** A kind of agent's Settings sections, in order, and the one its bare path opens. */
export type SettingsSections = {
  tabs: ReadonlyArray<{ key: SettingsSubTab; label: string }>;
  fallback: SettingsSubTab;
};

/** An ordinary agent's sections. */
export const SETTINGS_SUB_TABS: ReadonlyArray<{ key: SettingsSubTab; label: string }> = [
  { key: "permissions", label: "Permissions" },
  { key: "models", label: "Models" },
  { key: "voice", label: "Voice" },
  { key: "memory", label: "Memory" },
];

export const ORDINARY_SETTINGS_SECTIONS: SettingsSections = { tabs: SETTINGS_SUB_TABS, fallback: "permissions" };

export const HARNESS_SETTINGS_SECTIONS: SettingsSections = {
  tabs: [
    { key: "models", label: "Model" },
    { key: "computer", label: "Computer" },
    { key: "memory", label: "Memory" },
  ],
  fallback: "models",
};

export const RESERVED_SETTINGS_SECTIONS: SettingsSections = {
  tabs: [{ key: "models", label: "Models" }],
  fallback: "models",
};

/** The section a path segment names; the kind's default for none or one this kind does not have. */
export function settingsSubTabFromPath(
  segment: string | null | undefined,
  sections: SettingsSections = ORDINARY_SETTINGS_SECTIONS,
): SettingsSubTab {
  return sections.tabs.find((tab) => tab.key === segment)?.key ?? sections.fallback;
}

/** Where a section lives: the kind's default at the bare path, every other one under it. */
export function settingsSubTabPath(
  agentId: string,
  tab: SettingsSubTab,
  sections: SettingsSections = ORDINARY_SETTINGS_SECTIONS,
): string {
  const base = `/agents/${agentId}/settings`;
  return tab === sections.fallback ? base : `${base}/${tab}`;
}

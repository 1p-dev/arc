/**
 * The Admin pages whose bodies live in `pages/Settings.tsx`. These were the
 * Settings tab bar; each is now a route of its own under `/admin`, mounted by a
 * thin page component in `pages/admin/`. Runtime left on 2026-11-15 for a page
 * of its own (`pages/admin/AdminRuntime.tsx`).
 *
 * Visibility is no longer computed here: the Admin nav tree gates its own rows,
 * and a page reached by a direct URL renders regardless.
 */
export const SETTINGS_TABS = [
  "Branding",
  "Providers",
  "Models",
  "Memory",
  "Decision",
  "Search",
  "Development Testing",
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

const TAB_LABELS: Partial<Record<SettingsTab, string>> = {
  Providers: "Accounts",
  Models: "Agent Models",
  Memory: "Embedding Models",
  Decision: "Decision Models",
  Search: "Chat Index",
};

export function settingsTabLabel(tab: SettingsTab): string {
  return TAB_LABELS[tab] ?? tab;
}

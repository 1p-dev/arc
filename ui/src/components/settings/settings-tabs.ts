export const SETTINGS_TABS = [
  "Site",
  "Gateway",
  "Providers",
  "Vault",
  "Models",
  "Images",
  "Search",
  "Fold",
  "Voice",
  "Development Testing",
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

const TAB_LABELS: Partial<Record<SettingsTab, string>> = {
  Models: "Agent Models",
  Images: "Image Models",
};

const ADVANCED_SETTINGS_TABS: ReadonlySet<SettingsTab> = new Set(["Search", "Fold"]);
const DEVELOPMENT_SETTINGS_TABS: ReadonlySet<SettingsTab> = new Set([
  "Gateway",
  "Development Testing",
]);

export function settingsTabLabel(tab: SettingsTab): string {
  return TAB_LABELS[tab] ?? tab;
}

export function settingsTabSlug(tab: SettingsTab): string {
  return tab === "Development Testing" ? "development-testing" : tab.toLowerCase();
}

export function findSettingsTab(slug: string | null): SettingsTab | null {
  if (!slug) return null;
  const normalized = slug.toLowerCase();
  return SETTINGS_TABS.find((tab) => settingsTabSlug(tab) === normalized) ?? null;
}

export function isSettingsTabVisible(
  tab: SettingsTab,
  gates: {
    advancedMode: boolean;
    developmentMode: boolean;
    developmentEnabled: boolean;
  },
): boolean {
  if (ADVANCED_SETTINGS_TABS.has(tab)) return gates.advancedMode;
  if (DEVELOPMENT_SETTINGS_TABS.has(tab)) {
    return gates.developmentEnabled && gates.developmentMode;
  }
  return true;
}

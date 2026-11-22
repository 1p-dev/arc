import { useEffect, useState } from "react";
import {
  advancedSubTabFromPath,
  ORDINARY_ADVANCED_SECTIONS,
  type AdvancedSections,
  type AdvancedSubTab,
} from "./agent-advanced-tabs";
import {
  ORDINARY_SETTINGS_SECTIONS,
  RESERVED_SETTINGS_SECTIONS,
  settingsSubTabFromPath,
  type SettingsSections,
  type SettingsSubTab,
} from "./agent-settings-tabs";

/**
 * The agent page's top tab and its Settings and Advanced sections, as the URL
 * names them.
 *
 * The page read the URL once, when it mounted. An agent the roster has not yet
 * described as local shows only Info and Projects (`remoteAgentControlPolicy`),
 * so a deep link such as `/agents/<id>/settings/voice` or the permission card's
 * `/agents/<id>/settings/permissions`, opened before the roster caught up, found
 * no Settings tab, fell back to Info, and stayed there with the URL still naming
 * Settings. The URL now wins whenever the tab it names is on offer: when the
 * tabs arrive, and when the URL changes. Links from before Settings existed are
 * read in their new place by `agentPageLocation` before they reach this hook.
 *
 * The sections are the kind of agent's own (`agent-settings-tabs.ts`): a harness
 * agent opens `/settings` on Model, not Permissions. The roster may describe the
 * agent as a harness agent after the page mounts, so a change of kind reads the
 * URL again.
 */
export function useAgentPageTabs<Tab extends string>(params: {
  urlTab: string | null;
  urlSubTab: string | null;
  tabs: readonly Tab[];
  /** The tab when the URL names none on offer. */
  fallback: Tab;
  /** A reserved agent (Engram) has one top tab and one section, whatever the URL says. */
  reserved?: { tab: Tab } | null;
  /** The Settings sections this kind of agent has; an ordinary agent's when none are given. */
  settings?: SettingsSections;
  /** The Advanced sections this kind of agent has; an ordinary agent's when none are given. */
  advanced?: AdvancedSections;
}) {
  const { urlTab, urlSubTab, tabs, fallback, reserved } = params;
  const settings = params.settings ?? ORDINARY_SETTINGS_SECTIONS;
  const advanced = params.advanced ?? ORDINARY_ADVANCED_SECTIONS;
  const namedTab = urlTab ? tabs.find((tab) => tab.toLowerCase() === urlTab.toLowerCase()) : undefined;
  const [topTab, setTopTabState] = useState<Tab>(() => reserved?.tab ?? namedTab ?? fallback);
  const [settingsSubTab, setSettingsSubTabState] = useState<SettingsSubTab>(() =>
    settingsSubTabFromPath(urlSubTab, reserved ? RESERVED_SETTINGS_SECTIONS : settings),
  );
  const [advancedSubTab, setAdvancedSubTabState] = useState<AdvancedSubTab>(() =>
    advancedSubTabFromPath(urlSubTab, advanced),
  );

  useEffect(() => {
    if (reserved || !namedTab) return;
    setTopTabState(namedTab);
  }, [reserved, namedTab]);

  const urlNamesSettings = urlTab?.toLowerCase() === "settings";
  useEffect(() => {
    if (reserved || !urlNamesSettings) return;
    setSettingsSubTabState(settingsSubTabFromPath(urlSubTab, settings));
  }, [reserved, urlNamesSettings, urlSubTab, settings]);

  const urlNamesAdvanced = urlTab?.toLowerCase() === "advanced";
  useEffect(() => {
    if (reserved || !urlNamesAdvanced) return;
    setAdvancedSubTabState(advancedSubTabFromPath(urlSubTab, advanced));
  }, [reserved, urlNamesAdvanced, urlSubTab, advanced]);

  return { topTab, setTopTabState, settingsSubTab, setSettingsSubTabState, advancedSubTab, setAdvancedSubTabState };
}

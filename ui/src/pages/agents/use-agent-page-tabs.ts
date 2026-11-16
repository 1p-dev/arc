import { useEffect, useState } from "react";
import { advancedSubTabFromPath, type AdvancedSubTab } from "./agent-advanced-tabs";
import { settingsSubTabFromPath, type SettingsSubTab } from "./agent-settings-tabs";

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
 */
export function useAgentPageTabs<Tab extends string>(params: {
  urlTab: string | null;
  urlSubTab: string | null;
  tabs: readonly Tab[];
  /** The tab when the URL names none on offer. */
  fallback: Tab;
  /** A reserved agent (Engram) has one top tab and one section, whatever the URL says. */
  reserved?: { tab: Tab } | null;
}) {
  const { urlTab, urlSubTab, tabs, fallback, reserved } = params;
  const namedTab = urlTab ? tabs.find((tab) => tab.toLowerCase() === urlTab.toLowerCase()) : undefined;
  const [topTab, setTopTabState] = useState<Tab>(() => reserved?.tab ?? namedTab ?? fallback);
  const [settingsSubTab, setSettingsSubTabState] = useState<SettingsSubTab>(() =>
    settingsSubTabFromPath(urlSubTab, Boolean(reserved)),
  );
  const [advancedSubTab, setAdvancedSubTabState] = useState<AdvancedSubTab>(() => advancedSubTabFromPath(urlSubTab));

  useEffect(() => {
    if (reserved || !namedTab) return;
    setTopTabState(namedTab);
  }, [reserved, namedTab]);

  const urlNamesSettings = urlTab?.toLowerCase() === "settings";
  useEffect(() => {
    if (reserved || !urlNamesSettings) return;
    setSettingsSubTabState(settingsSubTabFromPath(urlSubTab, false));
  }, [reserved, urlNamesSettings, urlSubTab]);

  const urlNamesAdvanced = urlTab?.toLowerCase() === "advanced";
  useEffect(() => {
    if (reserved || !urlNamesAdvanced) return;
    setAdvancedSubTabState(advancedSubTabFromPath(urlSubTab));
  }, [reserved, urlNamesAdvanced, urlSubTab]);

  return { topTab, setTopTabState, settingsSubTab, setSettingsSubTabState, advancedSubTab, setAdvancedSubTabState };
}

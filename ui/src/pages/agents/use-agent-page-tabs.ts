import { useEffect, useState } from "react";
import { advancedSubTabFromPath, type AdvancedSubTab } from "./agent-advanced-tabs";

/**
 * The agent page's top tab and Advanced sub-tab, as the URL names them.
 *
 * The page read the URL once, when it mounted. An agent the roster has not yet
 * described as local shows only Info and Projects (`remoteAgentControlPolicy`),
 * so a deep link such as `/agents/<id>/advanced/voice` or the permission card's
 * `/agents/<id>/advanced/permissions`, opened before the roster caught up, found
 * no Advanced tab, fell back to Info, and stayed there with the URL still naming
 * Advanced. The URL now wins whenever the tab it names is on offer: when the
 * tabs arrive, and when the URL changes.
 */
export function useAgentPageTabs<Tab extends string>(params: {
  urlTab: string | null;
  urlSubTab: string | null;
  tabs: readonly Tab[];
  /** The tab when the URL names none on offer. */
  fallback: Tab;
  /** A reserved agent (Engram) has one top tab and one sub-tab, whatever the URL says. */
  reserved?: { tab: Tab } | null;
}) {
  const { urlTab, urlSubTab, tabs, fallback, reserved } = params;
  const namedTab = urlTab ? tabs.find((tab) => tab.toLowerCase() === urlTab.toLowerCase()) : undefined;
  const [topTab, setTopTabState] = useState<Tab>(() => reserved?.tab ?? namedTab ?? fallback);
  const [advancedSubTab, setAdvancedSubTabState] = useState<AdvancedSubTab>(() =>
    advancedSubTabFromPath(urlSubTab, Boolean(reserved)),
  );

  useEffect(() => {
    if (reserved || !namedTab) return;
    setTopTabState(namedTab);
  }, [reserved, namedTab]);

  const urlNamesAdvanced = urlTab?.toLowerCase() === "advanced";
  useEffect(() => {
    if (reserved || !urlNamesAdvanced) return;
    setAdvancedSubTabState(advancedSubTabFromPath(urlSubTab, false));
  }, [reserved, urlNamesAdvanced, urlSubTab]);

  return { topTab, setTopTabState, advancedSubTab, setAdvancedSubTabState };
}

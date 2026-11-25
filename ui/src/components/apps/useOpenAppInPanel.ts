import { useCallback } from "react";
import { usePanels } from "@/components/panels/usePanels";
import { useGateway } from "@/gateway/hooks";
import { ARC_LIVE_TABS, appPanelQuery, loadArcAppPanelView, type AppPanelView } from "@/lib/app-panel-view";
import { requestPanelsReveal } from "@/lib/panels-reveal";

/**
 * Open one of Arc's own apps in the side panel beside this chat, and bring the tabs forward: the one way in for the
 * org view's Full map and anything else that shows an app beside a chat (A-1123-01; Frank, 23 Nov 2026, 21:34: "Full
 * map opens the app in the side panel"). It opens the way the person chose (`lib/app-panel-view.ts`): the whole app, or
 * one of its tabs alone (Frank, 25 Nov 2026, 13:08). An app already open that way is focused rather than opened twice. Answers
 * false when there is no chat to open it beside, or the runtime refused the tab, so the caller can fall back to the
 * app's page.
 */
export function useOpenAppInPanel(
  sessionKey: string | undefined,
): (appName: string, title: string, chosen?: AppPanelView) => Promise<boolean> {
  const gateway = useGateway();
  const panels = usePanels(sessionKey);
  const { open, focus } = panels;
  const tabs = panels.state.tabs;
  return useCallback(
    async (appName: string, title: string, chosen?: AppPanelView) => {
      if (!sessionKey) return false;
      // A view just chosen in the app menu is used as chosen, not read back from the store it is being saved to.
      const view = chosen ?? (await loadArcAppPanelView(gateway ?? null, appName));
      const query = appPanelQuery(view);
      const existing = tabs.find((tab) => tab.kind === "app" && tab.source.appName === appName && tab.source.query === query);
      if (existing) {
        focus(existing.id);
      } else {
        const label = view.panel === "tab" ? (ARC_LIVE_TABS.find((tab) => tab.id === view.tab)?.label ?? view.tab) : null;
        const opened = await open({
          kind: "app",
          title: label ? `${title}: ${label}` : title,
          source: { appName, ...(query ? { query } : {}) },
          // A tab of its own for this view: no tab shows it (looked for above), and the runtime would otherwise take
          // an open of the same app as the tab already open (`panels/state.ts`, one tab per app), keep that tab's title
          // and view, and show nothing new; the app menu, about to close that tab, would close the pane.
          fresh: true,
        });
        if (!opened.ok) return false;
      }
      requestPanelsReveal(sessionKey);
      return true;
    },
    [gateway, sessionKey, tabs, open, focus],
  );
}

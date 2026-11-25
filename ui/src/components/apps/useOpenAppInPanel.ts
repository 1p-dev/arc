import { useCallback } from "react";
import { usePanels } from "@/components/panels/usePanels";
import { requestPanelsReveal } from "@/lib/panels-reveal";

/**
 * Open one of Arc's own apps in the side panel beside this chat, and bring the tabs forward: the one way in for the
 * org view's Full map and anything else that shows an app beside a chat (A-1123-01; Frank, 23 Nov 2026, 21:34: "Full
 * map opens the app in the side panel"). An app already open in a tab is focused rather than opened twice. Answers
 * false when there is no chat to open it beside, or the runtime refused the tab, so the caller can fall back to the
 * app's page.
 */
export function useOpenAppInPanel(sessionKey: string | undefined): (appName: string, title: string) => Promise<boolean> {
  const panels = usePanels(sessionKey);
  const { open, focus } = panels;
  const tabs = panels.state.tabs;
  return useCallback(
    async (appName: string, title: string) => {
      if (!sessionKey) return false;
      const existing = tabs.find((tab) => tab.kind === "app" && tab.source.appName === appName);
      if (existing) {
        focus(existing.id);
      } else {
        const opened = await open({ kind: "app", title, source: { appName } });
        if (!opened.ok) return false;
      }
      requestPanelsReveal(sessionKey);
      return true;
    },
    [sessionKey, tabs, open, focus],
  );
}

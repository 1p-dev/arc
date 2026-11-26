import { useCallback, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AppInProject, AppView } from "@/components/apps/AppView";
import { openInThisWindow } from "@/components/apps/app-open-actions";
import { readAppViewQuery } from "@/components/apps/app-view";
import { appOwnProject, useAppProject } from "@/components/apps/useAppProject";
import { useOpenAppInPanel } from "@/components/apps/useOpenAppInPanel";
import { appPanelQuery, type AppPanelView } from "@/lib/app-panel-view";
import { APP_WINDOW_FEATURES, appAddress, appWindowHref, isAppProjectId } from "@/lib/app-routes";
import type { PanelsApi } from "./usePanels";
import type { PanelTab } from "./types";

/**
 * An app tab's body: one of Arc's own apps beside the chat, live, in the chat's project (the org view's part 1). The
 * tab stays mounted while another is shown (PanelHost, B8), so the app keeps its connection and its state.
 *
 * - It opens at the tab's saved view (`view.query`), else at the view it was opened at (`source.query`, one tab alone
 *   when the person chose that) on this chat's arc (`chat=<sessionKey>`), and saves the view the app says it shows, so
 *   a reload comes back to it.
 * - The app menu in the app's bar (`AppView`, `AppPlaceMenu`) moves it to a page or a window of its own, and the app's
 *   own `{ t: "popout" }` to a window: the app moves, it is not copied, and the tab closes. The window is told this tab's chat outside the view, and reads its project
 *   from that: the app chooses the view, never the project.
 * - What the app asks to open opens in the main pane, and the tab stays.
 */
export function AppTabBody({ tab, panels, sessionKey }: { tab: PanelTab; panels: PanelsApi; sessionKey?: string }) {
  const name = tab.source.appName ?? "";
  const navigate = useNavigate();
  // A project's app (A-1126-04) opens in its own project, whatever project this chat is in; Arc's own in the chat's.
  const appProjectId = tab.source.projectId === undefined ? undefined : isAppProjectId(tab.source.projectId) ? tab.source.projectId : null;
  const chatProject = useAppProject(appProjectId === undefined ? (sessionKey ?? null) : null);
  const project = appProjectId === undefined ? chatProject : appOwnProject(appProjectId);
  const [initialQuery] = useState(() => {
    const saved = typeof tab.view?.query === "string" ? readAppViewQuery(tab.view.query) : null;
    if (saved !== null) return saved;
    // The view it was opened at (one of its tabs alone, by the person's choice), on this chat's arc.
    const opened = new URLSearchParams(readAppViewQuery(tab.source.query ?? "") ?? "");
    if (sessionKey && !opened.has("chat")) opened.set("chat", sessionKey);
    return opened.toString();
  });
  const view = useRef(initialQuery);

  const onView = useCallback(
    (query: string) => {
      view.current = query;
      panels.saveView(tab.id, { query });
    },
    [panels, tab.id],
  );
  const popOut = useCallback(() => {
    // The chat goes in outside the view: the window's project is read from it, and the app's view cannot choose it.
    const href = appWindowHref(appAddress(name, appProjectId), view.current, sessionKey);
    if (!href) return;
    // Not `noopener`: the window hands what the app asks to open back to this one (`app-open-actions.ts`).
    const opened = window.open(href, "_blank", APP_WINDOW_FEATURES);
    if (opened) panels.close(tab.id);
  }, [appProjectId, name, panels, sessionKey, tab.id]);

  // The preview pane's own view of the app (A-1126-02): the whole app, or one of its tabs alone, as this tab was opened.
  // A choice in the app menu shows the open pane that way at once: the tab for that view opens (or comes forward, if it
  // is open already) under its own title, and this one closes.
  const openInPanel = useOpenAppInPanel(sessionKey);
  const opened = new URLSearchParams(tab.source.query ?? "");
  const currentPane: AppPanelView =
    opened.get("single") === "1" && opened.get("tab") ? { panel: "tab", tab: opened.get("tab") as string } : { panel: "whole" };
  const showPane = useCallback(
    (next: AppPanelView, appTitle: string) => {
      if ((appPanelQuery(next) ?? "") === (tab.source.query ?? "")) return;
      void openInPanel(name, appTitle, next).then((ok) => {
        if (ok) panels.close(tab.id);
      });
    },
    [name, openInPanel, panels, tab.id, tab.source.query],
  );

  return (
    <>
      <AppInProject project={project}>
        {(projectId) => (
          <AppView
            name={name}
            place="panel"
            projectId={projectId}
            appProjectId={appProjectId ?? null}
            chat={sessionKey ?? null}
            initialQuery={initialQuery}
            onOpen={(ask) => openInThisWindow(ask, navigate)}
            onView={onView}
            onPopout={popOut}
            // The app menu moved it to a page or beside another chat: this tab closes, so it is in one place.
            onLeave={() => panels.close(tab.id)}
            pane={{ current: currentPane, show: showPane }}
          />
        )}
      </AppInProject>
    </>
  );
}

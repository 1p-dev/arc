import { useCallback, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { PictureInPicture2 } from "lucide-react";
import { AppInProject, AppView } from "@/components/apps/AppView";
import { openInThisWindow } from "@/components/apps/app-open-actions";
import { readAppViewQuery } from "@/components/apps/app-view";
import { useAppProject } from "@/components/apps/useAppProject";
import { APP_WINDOW_FEATURES, arcAppWindowHref } from "@/lib/app-routes";
import { PANEL_BAND_BUTTON, PanelBandControls, usePanelControlsSlot } from "./panel-controls-slot";
import type { PanelsApi } from "./usePanels";
import type { PanelTab } from "./types";

/**
 * An app tab's body: one of Arc's own apps beside the chat, live, in the chat's project (the org view's part 1). The
 * tab stays mounted while another is shown (PanelHost, B8), so the app keeps its connection and its state.
 *
 * - It opens at the tab's saved view (`view.query`), else at the view it was opened at (`source.query`, one tab alone
 *   when the person chose that) on this chat's arc (`chat=<sessionKey>`), and saves the view the app says it shows, so
 *   a reload comes back to it.
 * - Pop out, from the band or from the app (`{ t: "popout" }`), opens the app's own window at that view and closes
 *   the tab: the app moves, it is not copied. The window is told this tab's chat outside the view, and reads its project
 *   from that: the app chooses the view, never the project.
 * - What the app asks to open opens in the main pane, and the tab stays.
 */
export function AppTabBody({ tab, panels, sessionKey }: { tab: PanelTab; panels: PanelsApi; sessionKey?: string }) {
  const name = tab.source.appName ?? "";
  const navigate = useNavigate();
  const slot = usePanelControlsSlot();
  const project = useAppProject(sessionKey ?? null);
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
    const href = arcAppWindowHref(name, view.current, sessionKey);
    if (!href) return;
    // Not `noopener`: the window hands what the app asks to open back to this one (`app-open-actions.ts`).
    const opened = window.open(href, "_blank", APP_WINDOW_FEATURES);
    if (opened) panels.close(tab.id);
  }, [name, panels, sessionKey, tab.id]);

  return (
    <>
      <PanelBandControls slot={slot ?? null}>
        <button type="button" className={PANEL_BAND_BUTTON} onClick={popOut} title="Pop out to a window" aria-label="Pop out to a window of its own">
          <PictureInPicture2 className="h-4 w-4" aria-hidden="true" />
        </button>
      </PanelBandControls>
      <AppInProject project={project}>
        {(projectId) => (
          <AppView
            name={name}
            place="panel"
            projectId={projectId}
            chat={sessionKey ?? null}
            initialQuery={initialQuery}
            onOpen={(ask) => openInThisWindow(ask, navigate)}
            onView={onView}
            onPopout={popOut}
          />
        )}
      </AppInProject>
    </>
  );
}

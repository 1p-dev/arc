import { useEffect } from "react";
import { useLocation, useParams } from "react-router-dom";
import { AppInProject, AppView } from "@/components/apps/AppView";
import { openFromAppWindow } from "@/components/apps/app-open-actions";
import { useAppProject } from "@/components/apps/useAppProject";
import { arcAppWindowHref, splitAppWindowSearch } from "@/lib/app-routes";

/**
 * One of Arc's own apps in a window of its own, with no shell: `/apps/window/arc/<name>?<view>`, where a panel tab's
 * pop-out moves it (T-57aecc456746's rule: live wherever it is shown). It opens with the view in its address, and
 * keeps the address at the view the app says it shows, so a reload or a bookmark comes back to it. What the app asks
 * to open goes to the Arc window that opened this one, else to a new tab of Arc (`app-open-actions.ts`).
 *
 * The project it opens in is the host's: the chat the tab sat beside rides in the address outside the view
 * (`APP_WINDOW_HOST_CHAT`), and the window reads that chat's project itself, on its own connection. The view's own
 * `chat=` is the app's word and decides nothing here; a chat that cannot be read opens no app.
 */
export default function AppWindowPage() {
  const { name = "" } = useParams<{ name: string }>();
  const { search } = useLocation();
  const { hostChat, view } = splitAppWindowSearch(search);
  const project = useAppProject(hostChat);

  useEffect(() => {
    document.documentElement.dataset.appWindow = name;
    return () => {
      delete document.documentElement.dataset.appWindow;
    };
  }, [name]);

  return (
    <div className="h-dvh w-full bg-background" data-app-window={name}>
      <AppInProject project={project}>
        {(projectId) => (
          <AppView
            key={`${name}${search}`}
            name={name}
            place="window"
            projectId={projectId}
            chat={hostChat}
            initialQuery={view}
            onOpen={(ask) => openFromAppWindow(ask)}
            // The address follows the view without a navigation, which would open the app again.
            onView={(query) => {
              const href = arcAppWindowHref(name, query, hostChat);
              if (href) window.history.replaceState(window.history.state, "", href);
            }}
          />
        )}
      </AppInProject>
    </div>
  );
}

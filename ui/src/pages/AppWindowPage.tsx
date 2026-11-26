import { useEffect } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { AppInProject, AppView } from "@/components/apps/AppView";
import { openFromAppWindow } from "@/components/apps/app-open-actions";
import { appOwnProject, useAppProject } from "@/components/apps/useAppProject";
import { appAddress, appWindowHref, arcAppManifestHref, isAppProjectId, splitAppWindowSearch } from "@/lib/app-routes";

/**
 * One of Arc's own apps in a window of its own, with no shell: `/apps/window/arc/<name>/?<view>`, where a panel tab's
 * pop-out moves it (T-57aecc456746's rule: live wherever it is shown). It opens with the view in its address, and
 * keeps the address at the view the app says it shows, so a reload or a bookmark comes back to it. What the app asks
 * to open goes to the Arc window that opened this one, else to a new tab of Arc (`app-open-actions.ts`).
 *
 * The project it opens in is the host's: the chat the tab sat beside rides in the address outside the view
 * (`APP_WINDOW_HOST_CHAT`), and the window reads that chat's project itself, on its own connection. The view's own
 * `chat=` is the app's word and decides nothing here; a chat that cannot be read opens no app.
 */
export default function AppWindowPage() {
  const { name = "", projectId } = useParams<{ name: string; projectId?: string }>();
  const { pathname, search } = useLocation();
  const { hostChat, view } = splitAppWindowSearch(search);
  // `/apps/window/project/<projectId>/<name>/`: a project's app (A-1126-04), held to its own project, whatever project
  // the host's chat is in; one of Arc's own opens in the host chat's project.
  const appProjectId = projectId === undefined ? undefined : isAppProjectId(projectId) ? projectId : null;
  const hostProject = useAppProject(appProjectId === undefined ? hostChat : null);
  const project = appProjectId === undefined ? hostProject : appOwnProject(appProjectId);
  const address = appAddress(name, appProjectId);

  useEffect(() => {
    document.documentElement.dataset.appWindow = name;
    return () => {
      delete document.documentElement.dataset.appWindow;
    };
  }, [name]);

  // Install (A-1124-17): the window is its app's own page, inside the app's install scope (`/apps/window/arc/<name>/`,
  // with the slash; an older address without it is put right in place), and names the app's manifest instead of Arc's
  // while it is open, so the browser offers to install "Live arc" here, not Arc.
  const navigate = useNavigate();
  useEffect(() => {
    if (!pathname.endsWith("/")) navigate(`${pathname}/${search}`, { replace: true });
  }, [navigate, pathname, search]);
  useEffect(() => {
    // Installing is for Arc's own apps (`/__apps__/arc/`, runtime apps/app-install.ts); a project's app keeps Arc's.
    const href = appProjectId === undefined ? arcAppManifestHref(name) : null;
    const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    if (!href || !link) return;
    const before = link.getAttribute("href");
    link.setAttribute("href", href);
    return () => {
      if (before === null) link.removeAttribute("href");
      else link.setAttribute("href", before);
    };
  }, [name, appProjectId]);

  return (
    <div className="h-dvh w-full bg-background" data-app-window={name}>
      <AppInProject project={project}>
        {(projectIdOpen) => (
          <AppView
            key={`${projectId ?? ""}/${name}${search}`}
            name={name}
            place="window"
            projectId={projectIdOpen}
            appProjectId={appProjectId ?? null}
            chat={hostChat}
            initialQuery={view}
            onOpen={(ask) => openFromAppWindow(ask)}
            // The address follows the view without a navigation, which would open the app again.
            onView={(query) => {
              const href = appWindowHref(address, query, hostChat);
              if (href) window.history.replaceState(window.history.state, "", href);
            }}
          />
        )}
      </AppInProject>
    </div>
  );
}

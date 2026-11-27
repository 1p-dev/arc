import { useCallback, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { AppInProject, AppView } from "@/components/apps/AppView";
import { openInThisWindow } from "@/components/apps/app-open-actions";
import { appOwnProject, useAppProject } from "@/components/apps/useAppProject";
import { isAppProjectId } from "@/lib/app-routes";
import { useArcTarget } from "@/components/apps/useArcTarget";
import { ARC_LIVE_APP_NAME, useNewestArcChat } from "@/components/apps/useNewestArcChat";
import type { AppSessionState } from "@/components/apps/useAppSession";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * An app of this installation as a page: one of Arc's own at `/apps/arc/<name>`, a project's at
 * `/apps/project/<projectId>/<name>` (A-1126-04, held to its own project), its sandboxed frame filling the page, with no header. The page's own query
 * goes on to the app (`?chat=<sessionKey>` tells the live arc app which arc to show), and a new query is a new
 * session and a new frame. The app opens in the project of the chat it names (a chat with no readable project opens
 * none), else the selected one, settled once (`useAppProject`). Live arc opened bare (no `?chat=`) asks the runtime
 * which arc the selected project opens on (`arc.target`, D-1127): a pretend project (Harness Testing) opens on its own
 * arc, and any other opens as if from the chat of the arc that wrote to the journal last (`useNewestArcChat`), so it
 * opens in that arc's project and shows it. An answer the page cannot read opens nothing: it never falls back to that
 * arc, which may be the real one.
 */

const APP_PAGE_ASSIST_DEF = defineAssist({
  id: "app-page",
  title: "App",
  coverage: {
    level: "info",
    notes:
      "The assistant explains the page and what an app is; what the app shows and does is the app's own. " +
      "Opening an app is the operator's: the assistant can say where it is, not open it for them.",
  },
  summary:
    "An Arc app opened as a page from the menu: a small web app shown in a sandboxed frame. Arc's own apps reach " +
    "Arc as the operator through a short-lived session of their own, never the browser's sign-in, within one project, " +
    "and close when the page is left. The live arc app shows an arc as it runs: what waits on the operator, its " +
    "divisions as lanes over the last half hour, what runs and the journal, and opens the chat, agent or job behind an " +
    "item when asked.",
  skills: ["arc-apps"],
  panel: { title: "Apps", placeholder: "Ask about this app…" },
  prompts: [{ id: "what-is-this-app", label: "What does this app show?", prompt: "What does this app show, and where does it get it from?" }],
});

/** A project's app's page names its project (`/apps/project/<projectId>/<name>`, A-1126-04): null when that is not one. */
type AppPageProject = { appProjectId?: string | null };

function AppPageBody({ name, search, appProjectId }: { name: string; search: string } & AppPageProject) {
  const navigate = useNavigate();
  // One of Arc's own opens in the chat's project, else the selected one; a project's app in its own project.
  const chatProject = useAppProject(appProjectId === undefined ? new URLSearchParams(search).get("chat") : null);
  const project = appProjectId === undefined ? chatProject : appOwnProject(appProjectId);
  const [app, setApp] = useState<{ title: string; description: string } | null>(null);
  const onState = useCallback((state: AppSessionState) => {
    if (state.status === "ready" || state.status === "ended") setApp(state.app);
  }, []);

  // No header and no box (Frank, 25 Nov 2026, 19:26-19:28): the app fills the page as any page's content does, its
  // own thin scroll bar at the page's edge, starting under the status corner's row (on a phone the top row is its own
  // row already, so nothing more), whose round controls carry the
  // app menu beside the bell (`menuInCorner`). The title stays for screen readers.
  return (
    <div className="flex h-full min-h-0 flex-col bg-background md:pt-14" data-app-page={name}>
      <h1 className="sr-only">{app?.title ?? name}</h1>
      <div className="min-h-0 flex-1">
        <AppInProject project={project}>
          {(projectId) => (
            <AppView
              name={name}
              place="page"
              projectId={projectId}
              appProjectId={appProjectId ?? null}
              chat={new URLSearchParams(search).get("chat")}
              initialQuery={search}
              onOpen={(ask) => openInThisWindow(ask, navigate)}
              onState={onState}
              menuInCorner
            />
          )}
        </AppInProject>
      </div>
    </div>
  );
}

/** The page's query with `chat` set, as if the page had been opened from that chat. */
function withChat(search: string, chat: string): string {
  const params = new URLSearchParams(search);
  params.set("chat", chat);
  return `?${params.toString()}`;
}

/** Live arc opened bare, in a project that is not pretend: the arc that wrote to the journal last. */
function NewestLiveArc({ name, search }: { name: string; search: string }) {
  const newest = useNewestArcChat(true);
  if (!newest.settled) return null;
  return <AppPageBody name={name} search={newest.chat ? withChat(search, newest.chat) : search} />;
}

/** Live arc opened bare: the runtime says which arc the selected project opens on, then the app opens. */
function BareLiveArc({ name, search }: { name: string; search: string }) {
  const target = useArcTarget();
  if (!target.settled) return null;
  if (target.notSetUp) {
    return (
      <p className="p-6 text-sm text-muted-foreground" role="status">
        Live arc's settings could not be read (see the gateway log), so it will not pick an arc by itself. To see the real
        arc, open Live arc from one of its chats.
      </p>
    );
  }
  if (target.failed) {
    return (
      <p className="p-6 text-sm text-muted-foreground" role="status">
        Live arc could not tell which arc to open here. Open it again, or open it from a chat.
      </p>
    );
  }
  if (target.pretend) {
    return <AppPageBody name={name} search={target.chat ? withChat(search, target.chat) : search} />;
  }
  return <NewestLiveArc name={name} search={search} />;
}

/** The page at one address: Live arc opened bare first finds its arc, then the app opens. */
function AppPageAt({ name, search, appProjectId }: { name: string; search: string } & AppPageProject) {
  const bare = appProjectId === undefined && name === ARC_LIVE_APP_NAME && !new URLSearchParams(search).has("chat");
  if (bare) return <BareLiveArc name={name} search={search} />;
  return <AppPageBody name={name} search={search} appProjectId={appProjectId} />;
}

export default function AppPage() {
  useAssistDefinition(APP_PAGE_ASSIST_DEF, "page");
  const { name = "", projectId } = useParams<{ name: string; projectId?: string }>();
  const { search } = useLocation();
  // `/apps/project/<projectId>/<name>`: a project's app; the id must be one the project store could hold.
  const appProjectId = projectId === undefined ? undefined : isAppProjectId(projectId) ? projectId : null;
  return <AppPageAt key={`${projectId ?? ""}/${name}${search}`} name={name} search={search} appProjectId={appProjectId} />;
}

import { useCallback, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { AppInProject, AppView } from "@/components/apps/AppView";
import { appPageMountKey, parseEntryIdParam } from "@/components/apps/app-frame-protocol";
import { openInThisWindow } from "@/components/apps/app-open-actions";
import { appOwnProject, useAppProject } from "@/components/apps/useAppProject";
import { isAppProjectId } from "@/lib/app-routes";
import { ARC_LIVE_APP_NAME, useArcTarget } from "@/components/apps/useArcTarget";
import { useEntryProjectSwitch } from "@/components/apps/useEntryProject";
import type { AppSessionState } from "@/components/apps/useAppSession";
import { useProject } from "@/contexts/ProjectContext";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * An app of this installation as a page: one of Arc's own at `/apps/arc/<name>`, a project's at
 * `/apps/project/<projectId>/<name>` (A-1126-04, held to its own project), its sandboxed frame filling the page, with no header. The page's own query
 * goes on to the app (`?chat=<sessionKey>` tells the live arc app which arc to show), and a new query is a new
 * session and a new frame. The app opens in the project of the chat it names (a chat with no readable project opens
 * none), else the selected one, settled once (`useAppProject`). Live arc opened bare (no `?chat=`) asks the runtime
 * which arc the selected project opens on (`arc.target`, D-1127): a pretend project (Harness Testing) opens on its own
 * arc, and any other opens as if from the chat of the arc that wrote to the journal last in any project but a pretend
 * one (A-1123-01), so it opens in that arc's project and shows it. The runtime finds both, so a test writing in a
 * pretend project never moves the operator's bare Live arc. An answer the page cannot read opens nothing: the page
 * never guesses an arc itself.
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
type AppPageProject = { appProjectId?: string | null; pretend?: boolean; allowAllProjects?: boolean };

/** Live arc's entry link waits while the shell moves to the entry's project (`useEntryProjectSwitch`). */
type EntryHold = { entryHeld?: boolean };

function AppPageBody({
  name,
  search,
  navigateKey,
  appProjectId,
  pretend = false,
  allowAllProjects = false,
  entryHeld = false,
}: { name: string; search: string; navigateKey?: string } & AppPageProject & EntryHold) {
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
              pretend={pretend}
              allowAllProjects={allowAllProjects}
              initialQuery={search}
              navigateEntryId={name === ARC_LIVE_APP_NAME && !entryHeld ? parseEntryIdParam(search) : null}
              navigateKey={name === ARC_LIVE_APP_NAME ? navigateKey : undefined}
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

/**
 * Live arc opened bare (from Dashboard or `/apps/arc/arc-live` with no `?chat=`): asks the runtime first so pretend
 * projects stay isolated and a dropped pretend setting opens nothing (D-1127). Live arc serves every
 * project with or without an arc:
 * - pretend project (never on All projects): opens on its own pretend chat with `pretend` pinned;
 * - All projects: opens with `allowAllProjects` and the newest non-pretend arc chat (if any) so arc tabs appear when
 *   the install has an arc and stay hidden when it does not;
 * - concrete non-pretend project: stays in the selected project with no cross-project `?chat=` so a project with no
 *   arc opens cleanly in no-arc mode rather than jumping to another project's arc.
 */
function BareLiveArc({ name, search, navigateKey, entryHeld }: { name: string; search: string; navigateKey?: string } & EntryHold) {
  const { allProjects } = useProject();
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
  const inAllProjects = allProjects === true;
  // On All projects Live arc reads every project, so it is never held to a pretend one.
  if (target.pretend && !inAllProjects) {
    return (
      <AppPageBody
        name={name}
        search={target.chat ? withChat(search, target.chat) : search}
        navigateKey={navigateKey}
        entryHeld={entryHeld}
        pretend
      />
    );
  }
  const chat = target.pretend ? null : target.chat;
  const nextSearch = inAllProjects && chat ? withChat(search, chat) : search;
  return <AppPageBody name={name} search={nextSearch} navigateKey={navigateKey} entryHeld={entryHeld} allowAllProjects />;
}

/**
 * The page at one address: Live arc opened bare first finds its arc, then the app opens. A link to one of Live arc's
 * inbox entries (`?entry=<id>`) first moves the shell to the entry's own project, or to All projects when that project
 * cannot be resolved or seen (`useEntryProjectSwitch`). The app opens only once that is done. An app already open opens
 * again after a switch, in the new scope and on the entry: a pretend project's Live arc is held to that project and
 * would not follow the picker out of it, nor another into one.
 */
function AppPageAt({
  name,
  search,
  navigateKey,
  appProjectId,
}: { name: string; search: string; navigateKey?: string } & AppPageProject) {
  const liveArc = appProjectId === undefined && name === ARC_LIVE_APP_NAME;
  const { ready: entryReady, switches } = useEntryProjectSwitch(liveArc ? parseEntryIdParam(search) : null, navigateKey);
  const [opened, setOpened] = useState(entryReady);
  if (entryReady && !opened) setOpened(true);
  if (!opened) return null;
  const entryHeld = !entryReady;
  const bare = liveArc && !new URLSearchParams(search).has("chat");
  if (bare) return <BareLiveArc key={switches} name={name} search={search} navigateKey={navigateKey} entryHeld={entryHeld} />;
  return (
    <AppPageBody key={switches} name={name} search={search} navigateKey={navigateKey} appProjectId={appProjectId} entryHeld={entryHeld} />
  );
}

/** Live arc mounted directly at `/dashboard`: identical to `/apps/arc/arc-live`, keeping the Dashboard nav active. */
export function LiveArcPage() {
  const { search, key } = useLocation();
  return (
    <AppPageAt
      key={appPageMountKey(undefined, ARC_LIVE_APP_NAME, search)}
      name={ARC_LIVE_APP_NAME}
      search={search}
      navigateKey={key}
    />
  );
}

export default function AppPage() {
  useAssistDefinition(APP_PAGE_ASSIST_DEF, "page");
  const { name = "", projectId } = useParams<{ name: string; projectId?: string }>();
  const { search, key } = useLocation();
  // `/apps/project/<projectId>/<name>`: a project's app; the id must be one the project store could hold.
  const appProjectId = projectId === undefined ? undefined : isAppProjectId(projectId) ? projectId : null;
  return (
    <AppPageAt
      key={appPageMountKey(projectId, name, search)}
      name={name}
      search={search}
      navigateKey={key}
      appProjectId={appProjectId}
    />
  );
}

import { useCallback, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { AppWindow } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { AppInProject, AppView } from "@/components/apps/AppView";
import { openInThisWindow } from "@/components/apps/app-open-actions";
import { useAppProject } from "@/components/apps/useAppProject";
import { ARC_LIVE_APP_NAME, useNewestArcChat } from "@/components/apps/useNewestArcChat";
import type { AppSessionState } from "@/components/apps/useAppSession";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * One of Arc's own apps as a page: `/apps/arc/<name>`, the app's title over its sandboxed frame. The page's own query
 * goes on to the app (`?chat=<sessionKey>` tells the live arc app which arc to show), and a new query is a new
 * session and a new frame. The app opens in the project of the chat it names (a chat with no readable project opens
 * none), else the selected one, settled once (`useAppProject`). Live arc opened bare (no `?chat=`) opens as if from the
 * chat of the arc that wrote to the journal last (`useNewestArcChat`), so it opens in that arc's project and shows it.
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
  skills: ["ui-apps"],
  panel: { title: "Apps", placeholder: "Ask about this app…" },
  prompts: [{ id: "what-is-this-app", label: "What does this app show?", prompt: "What does this app show, and where does it get it from?" }],
});

function AppPageBody({ name, search }: { name: string; search: string }) {
  const navigate = useNavigate();
  const project = useAppProject(new URLSearchParams(search).get("chat"));
  const [app, setApp] = useState<{ title: string; description: string } | null>(null);
  const onState = useCallback((state: AppSessionState) => {
    if (state.status === "ready" || state.status === "ended") setApp(state.app);
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-app-page={name}>
      <div className="px-[var(--page-gutter)] pb-4 pt-10">
        <PageHeader icon={AppWindow} title={app?.title ?? name} description={app?.description || undefined} />
      </div>
      <div className="min-h-0 flex-1 px-[var(--page-gutter)] pb-6">
        <AppInProject project={project}>
          {(projectId) => (
            <AppView
              name={name}
              place="page"
              projectId={projectId}
              chat={new URLSearchParams(search).get("chat")}
              initialQuery={search}
              onOpen={(ask) => openInThisWindow(ask, navigate)}
              onState={onState}
              className="overflow-hidden rounded-lg"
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

/** The page at one address: Live arc opened bare first finds its arc, then the app opens. */
function AppPageAt({ name, search }: { name: string; search: string }) {
  const bare = name === ARC_LIVE_APP_NAME && !new URLSearchParams(search).has("chat");
  const newest = useNewestArcChat(bare);
  if (!newest.settled) return null;
  return <AppPageBody name={name} search={bare && newest.chat ? withChat(search, newest.chat) : search} />;
}

export default function AppPage() {
  useAssistDefinition(APP_PAGE_ASSIST_DEF, "page");
  const { name = "" } = useParams<{ name: string }>();
  const { search } = useLocation();
  return <AppPageAt key={`${name}${search}`} name={name} search={search} />;
}

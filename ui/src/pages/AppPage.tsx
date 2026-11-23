import { useState, type ReactNode } from "react";
import { useLocation, useParams } from "react-router-dom";
import { AppWindow } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { AppFrame, type AppFrameFault } from "@/components/apps/AppFrame";
import { useAppSession } from "@/components/apps/useAppSession";
import { appFrameSrc } from "@/lib/app-routes";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

/**
 * One of Arc's own apps as a page: `/apps/arc/<name>`, the app's title over its sandboxed frame. The page's own query
 * goes on to the app (`?chat=<sessionKey>` tells the live arc app which arc to show), and a new query is a new
 * session and a new frame.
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
    "Arc as the operator through a short-lived session of their own, never the browser's sign-in, and close when " +
    "the page is left. The live arc app shows an arc as it runs: what waits on the operator, its divisions as lanes " +
    "over the last half hour, what runs and the journal, and opens the chat behind an item when asked.",
  skills: ["ui-apps"],
  panel: { title: "Apps", placeholder: "Ask about this app…" },
  prompts: [{ id: "what-is-this-app", label: "What does this app show?", prompt: "What does this app show, and where does it get it from?" }],
});

const FAULT_WORDS: Record<AppFrameFault, string> = {
  left: "The app left its page, so its connection to Arc was closed.",
  "lost-sandbox": "This app could not be kept apart from the rest of Arc, so it was closed.",
  "second-ready": "The app asked to connect a second time, so it was closed.",
};

function Notice({ role, message, onReopen }: { role: "status" | "alert"; message: string; onReopen?: () => void }) {
  return (
    <div role={role} className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm">
      <p className="max-w-sm text-muted-foreground">{message}</p>
      {onReopen ? (
        <Button variant="outline" size="sm" onClick={onReopen}>
          Open the app again
        </Button>
      ) : null}
    </div>
  );
}

function AppPageBody({ name, search }: { name: string; search: string }) {
  const { state, reopen } = useAppSession(name);
  const [fault, setFault] = useState<{ instanceId: string; message: string } | null>(null);
  const app = state.status === "ready" || state.status === "ended" ? state.app : null;
  const faultMessage = state.status === "ready" && fault?.instanceId === state.session.instanceId ? fault.message : null;

  let body: ReactNode;
  if (state.status === "loading") body = <Notice role="status" message="Opening the app…" />;
  else if (state.status === "error") body = <Notice role="alert" message={state.message} />;
  else if (state.status === "ended") body = <Notice role="alert" message={state.message} onReopen={reopen} />;
  else if (faultMessage) body = <Notice role="alert" message={faultMessage} onReopen={reopen} />;
  else {
    const { session, host } = state;
    body = (
      <AppFrame
        src={appFrameSrc(session.src, search)}
        instanceId={session.instanceId}
        title={state.app.title}
        onPort={host.attachPort}
        onFault={(kind) => {
          host.dispose();
          setFault({ instanceId: session.instanceId, message: FAULT_WORDS[kind] });
        }}
        className="h-full w-full rounded-lg border-0 bg-card"
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-app-page={name}>
      <div className="px-[var(--page-gutter)] pb-4 pt-10">
        <PageHeader icon={AppWindow} title={app?.title ?? name} description={app?.description || undefined} />
      </div>
      <div className="min-h-0 flex-1 px-[var(--page-gutter)] pb-6">{body}</div>
    </div>
  );
}

export default function AppPage() {
  useAssistDefinition(APP_PAGE_ASSIST_DEF, "page");
  const { name = "" } = useParams<{ name: string }>();
  const { search } = useLocation();
  return <AppPageBody key={`${name}${search}`} name={name} search={search} />;
}

/**
 * The app places gallery: Arc's own app `arc-live` (`runtime/assets/apps/arc-live/`) shown by the branch's real
 * components, in a side panel tab beside a chat (the real `PanelHost` over one `app` tab, so the real `AppTabBody`)
 * and in a window of its own (the real `AppWindowPage` on its route, `/apps/window/arc/<name>`). Everything from
 * `AppView` down is the real thing: the session, the connection host, the relay, the opener and its checks, the
 * frame and its handshake. The gateway is a stand-in (`gallery-shell-gateway.ts`, with the app's calls added here),
 * and the app's own files, the SDK and the app's gateway socket are served by `gallery-app-places.shoot.mjs`, which
 * drives it. Nothing here ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-app-places.html`.
 *
 * Query parameters: `place=panel|window|page` (default panel), `project=<projectId>` (a project's own app, A-1126-04), `theme=light|dark|system` (system, as App.tsx allows), `chat=<sessionKey>` (the window's
 * chat, default the arc's root). The shooter opens the window at its real address, which it serves this page for.
 *
 * `window.__appPlaces` is for the shooter: where the main pane went (each allowed open), the drafts handed to a chat,
 * the calls on the page's own connection, the views the tab saved, the theme switch and the project switch (the page's
 * own project picker, which the app's context follows).
 */
/* eslint-disable react-refresh/only-export-components */
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider, useTheme } from "next-themes";
import "../src/index.css";
import PanelHost from "../src/components/panels/PanelHost";
import type { PanelsApi } from "../src/components/panels/usePanels";
import type { PanelTab, PanelTabView } from "../src/components/panels/types";
import AppPage from "../src/pages/AppPage";
import { setCornerPageSlot } from "../src/components/shell/corner-page-slot";
import { listenForInstallOffer } from "../src/lib/install-prompt";
import { Bell } from "lucide-react";
import AppWindowPage from "../src/pages/AppWindowPage";
import { SiteAssistContext } from "../src/site-assist/SiteAssistContext";
import { AppWindowOpenListener } from "../src/components/apps/AppWindowOpenListener";
import { appOpenPath, type AppPlaceKind } from "../src/components/apps/app-open";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { ProjectProvider, useProject } from "../src/contexts/ProjectContext";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { appAddress, appPageHref, appWindowHref, isAppProjectId } from "../src/lib/app-routes";
import { CHAT_DRAFT_OFFERED_EVENT, type ChatDraftOffered } from "../src/lib/chat-draft-handoff";
import { chatPathForSessionKey } from "../src/lib/chat-routes";
import { readComposerDraft } from "../src/lib/composer-drafts";
import { DEFAULT_PROJECT_ID } from "../src/monitors/projects";
import { createShellGateway } from "./gallery-shell-gateway";

/** The app's own gateway socket, which the shooter answers (`context.routeWebSocket`). */
const APP_PLACES_SOCKET_URL = "ws://gateway.app-places.test/ws";
/** The chat beside the tab: the sample arc's root (`arc-live-sample.js`). */
const ROOT_CHAT = "agent:main:main";
const APP_NAME = "arc-live";
/** How long the page's own connection takes to answer a chat check, so a flood of opens lands while one is checked. */
const CHECK_DELAY_MS = 350;
const THEME_KEY = "gallery-app-places-theme";
/** The side panel's width, about what Arc gives a panel beside a wide chat. */
const PANEL_WIDTH = 560;

const params = new URLSearchParams(window.location.search);
/**
 * `project=<projectId>`: the app is that project's own `arc-live` (A-1126-04), not Arc's, in every place: its tab names
 * the project, its page and its window are the project app's routes. It must stay in that project when the person
 * switches.
 */
const projectParam = params.get("project");
const APP_PROJECT = isAppProjectId(projectParam) ? projectParam : null;
const themeParam = params.get("theme");
if (themeParam === "light" || themeParam === "dark" || themeParam === "system") window.localStorage.setItem(THEME_KEY, themeParam);
// `?place=window` straight from the gallery's own address: the window's route, as a pop-out opens it.
if (params.get("place") === "window") {
  const chat = params.get("chat") || ROOT_CHAT;
  window.history.replaceState(null, "", appWindowHref(appAddress(APP_NAME, APP_PROJECT), new URLSearchParams({ chat }).toString(), chat));
}
const isWindow = window.location.pathname.startsWith("/apps/window/");
/** `?place=page`: the app as a page, the real `AppPage` at `/apps/arc/<name>`, as its menu row opens it. */
const isPage = params.get("place") === "page";

type GalleryHook = {
  /** Every place the main pane went after it first showed the chat. */
  navigations: string[];
  drafts: ChatDraftOffered[];
  calls: { method: string; params: Record<string, unknown> }[];
  views: PanelTabView[];
  setTheme: ((theme: string) => void) | null;
  switchProject: ((projectId: string) => void) | null;
  pathFor: (kind: AppPlaceKind, ref: string) => string;
  draftOf: (sessionKey: string) => string | null;
  /** The pane's own `panels.open`, as the runtime would add the tab: set by the side panel stand-in. */
  openPaneTab: ((tab: { title: string; source: PanelTab["source"]; fresh: boolean }) => string) | null;
};
const hook: GalleryHook = {
  navigations: [],
  drafts: [],
  calls: [],
  views: [],
  setTheme: null,
  switchProject: null,
  pathFor: (kind, ref) => appOpenPath({ kind, ref }),
  draftOf: (sessionKey) => readComposerDraft(sessionKey),
  openPaneTab: null,
};
(window as unknown as { __appPlaces: GalleryHook }).__appPlaces = hook;
window.addEventListener(CHAT_DRAFT_OFFERED_EVENT, (event) => hook.drafts.push((event as CustomEvent<ChatDraftOffered>).detail));

/** The chat catalogue the opener checks: the sample arc's chats in the default project, one in the Trash, one in another project. */
const chatRow = (sessionKey: string, title: string, extra: { projectId?: string; trashed?: boolean } = {}) => ({
  sessionKey,
  sessionId: `s-${sessionKey.split(":").at(-1)}`,
  agentId: "main",
  title,
  projectId: extra.projectId ?? DEFAULT_PROJECT_ID,
  trashed: extra.trashed ?? false,
});
const CATALOGUE = new Map(
  [
    chatRow(ROOT_CHAT, "Northwind launch"),
    chatRow("agent:main:ui", "UI manager"),
    chatRow("agent:main:orch", "Orchestration manager"),
    chatRow("agent:main:designer", "Design worker"),
    chatRow("agent:main:platform", "Platform manager"),
    chatRow("agent:main:arc", "Arc lead"),
    chatRow("agent:main:memory", "Memory manager"),
    chatRow("agent:main:old-plan", "Last spring's plan", { trashed: true }),
    chatRow("agent:main:garden-beds", "Raised beds", { projectId: "project-garden" }),
  ].map((row) => [row.sessionKey, row]),
);
/** `job.get` finds both; the default project's links hold only the first (a job's project is a link, not a field). */
const JOBS = new Map([
  ["job-weekly-report", { id: "job-weekly-report", name: "Weekly report" }],
  ["job-garden", { id: "job-garden", name: "Plant the beds" }],
]);
const DEFAULT_PROJECT_JOB_LINKS = [{ projectId: DEFAULT_PROJECT_ID, entityType: "job", entityId: "job-weekly-report" }];
const MANIFEST = { name: APP_NAME, title: "Live arc", description: "An arc as it runs.", places: ["page", "panel", "window"], version: "2.0.0" };

const hex32 = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const res = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });
const refused = (method: string, code: string, message: string): ResponseFrame => ({ type: "res", id: method, ok: false, error: { code, message } });

/** The app's calls on the page's own connection; null for the shell gateway to answer. */
async function appAnswer(method: string, p: Record<string, unknown>): Promise<ResponseFrame | null> {
  switch (method) {
    case "apps.get": {
      const name = (p.ref as { name?: unknown } | undefined)?.name;
      return name === APP_NAME ? res(method, { ok: true, app: { ok: true, manifest: MANIFEST } }) : res(method, { ok: false, message: "There is no such app." });
    }
    case "apps.session.mint": {
      const id = hex32();
      // The runtime's instance ids are `app_<32 hex>` and the frame address names the folder.
      return res(method, { ok: true, credential: `appcred_${hex32()}`, instanceId: `app_${id}`, src: `/__files__/app_${id}/`, expiresAt: Date.now() + 15 * 60_000 }); // A random stand-in per open, not a secret: secret-scan-ok
    }
    // The real usePanels (useOpenAppInPanel) opens a tab through the gateway: the side panel stand-in adds it.
    case "panels.open": {
      if (!hook.openPaneTab) return null;
      const tabId = hook.openPaneTab({ title: String(p.title ?? ""), source: p.source as PanelTab["source"], fresh: p.fresh === true });
      return res(method, { ok: true, tabId });
    }
    case "apps.session.renew":
      return res(method, { ok: true, expiresAt: Date.now() + 15 * 60_000 });
    case "session_index.get":
      await sleep(CHECK_DELAY_MS);
      return res(method, { session: CATALOGUE.get(String(p.sessionKey)) ?? null });
    case "project.links.list":
      return res(method, { links: p.projectId === DEFAULT_PROJECT_ID && p.entityType === "job" ? DEFAULT_PROJECT_JOB_LINKS : [] });
    case "job.get": {
      const job = JOBS.get(String(p.jobId));
      return job ? res(method, { job }) : refused(method, "NOT_FOUND", "No such job.");
    }
    default:
      return null;
  }
}

const shell = createShellGateway();
const gateway = new Proxy(shell, {
  get(target, prop) {
    if (prop === "socketUrl") return APP_PLACES_SOCKET_URL;
    if (prop === "request") {
      return async (method: string, p: Record<string, unknown> = {}) => {
        hook.calls.push({ method, params: p });
        return (await appAnswer(method, p)) ?? target.request(method, p);
      };
    }
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
}) as GatewayClient;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** Hands the shooter the person's theme switch. */
function ThemeHook() {
  const { setTheme } = useTheme();
  useEffect(() => {
    hook.setTheme = setTheme;
  }, [setTheme]);
  return null;
}

/** Hands the shooter the person's project switch: the page's own picker, which the app's context follows. */
function ProjectHook() {
  const { setSelectedProjectId } = useProject();
  useEffect(() => {
    hook.switchProject = setSelectedProjectId;
  }, [setSelectedProjectId]);
  return null;
}

/** Notes every place the main pane goes after the first, which is the chat itself. */
function NavProbe() {
  const location = useLocation();
  const [first] = useState(location.key);
  useEffect(() => {
    if (location.key !== first) hook.navigations.push(`${location.pathname}${location.search}`);
  }, [first, location.key, location.pathname, location.search]);
  return null;
}

/** The main pane: a stand-in chat that says where Arc went and what its composer was handed. */
function MainPane() {
  const { pathname } = useLocation();
  const atChat = pathname.startsWith("/chat/");
  const key = atChat ? pathname.slice("/chat/".length).split("/").map(decodeURIComponent).join(":") : null;
  const draft = key ? readComposerDraft(key) : null;
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-3 border-r border-border p-6" data-gallery-main>
      <p className="text-xs text-muted-foreground">The main pane (a stand-in for the chat page)</p>
      <h1 className="text-xl font-semibold">{key ? (CATALOGUE.get(key)?.title ?? key) : "Elsewhere in Arc"}</h1>
      <p className="text-sm" data-gallery-path={pathname}>
        At <code>{pathname}</code>
      </p>
      {draft ? (
        <div className="rounded-lg border border-border bg-card p-3 text-sm" data-gallery-draft>
          <p className="text-xs text-muted-foreground">In the composer, not sent</p>
          <p>{draft}</p>
        </div>
      ) : null}
    </div>
  );
}

const APP_TAB: PanelTab = {
  id: "app-1",
  kind: "app",
  title: "Live arc",
  source: { appName: APP_NAME, ...(APP_PROJECT ? { projectId: APP_PROJECT } : {}) },
  openedBy: "agent",
  openedAt: 0,
};

/** The chat with its side panel: one app tab, kept by this page as the runtime would keep it. */
function PanelPlace() {
  const [tabs, setTabs] = useState<PanelTab[]>([APP_TAB]);
  const [activeTabId, setActive] = useState<string | null>(APP_TAB.id);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  useEffect(() => {
    hook.openPaneTab = ({ title, source, fresh }) => {
      // As the runtime keeps one tab per app (`panels/state.ts`, `panelSourceKey`): an open of an app already open
      // takes that tab, its title and view kept, unless the open asks for a fresh one.
      const same = fresh ? undefined : tabsRef.current.find((t) => t.kind === "app" && t.source.appName === source.appName);
      if (same) {
        setTabs((current) => current.map((t) => (t.id === same.id ? { ...t, source } : t)));
        setActive(same.id);
        return same.id;
      }
      const id = `app-${Date.now()}`;
      setTabs((current) => [...current, { id, kind: "app", title, source, openedBy: "agent", openedAt: Date.now() }]);
      setActive(id);
      return id;
    };
    return () => {
      hook.openPaneTab = null;
    };
  }, []);
  const panels = useMemo<PanelsApi>(
    () => ({
      state: { tabs, activeTabId, rev: 1 },
      loaded: true,
      activeTab: tabs.find((t) => t.id === activeTabId) ?? null,
      open: async () => ({ ok: true }),
      focus: (id) => setActive(id),
      close: (id) => {
        setTabs((current) => current.filter((t) => t.id !== id));
        setActive((current) => (current === id ? null : current));
      },
      saveView: (_id, view) => {
        hook.views.push(view);
      },
      fileSaved: () => undefined,
    }),
    [tabs, activeTabId],
  );
  return (
    <div className="flex h-dvh w-full bg-background text-foreground">
      <NavProbe />
      <MainPane />
      {/* An inline width: Tailwind reads only `src/`, so a class that no component there uses is never generated here. */}
      <div className="h-full shrink-0" style={{ width: PANEL_WIDTH }} data-gallery-panel>
        {tabs.length ? (
          <PanelHost panels={panels} sessionKey={ROOT_CHAT} />
        ) : (
          <p className="p-6 text-sm text-muted-foreground" data-gallery-no-tabs>
            No tabs open.
          </p>
        )}
      </div>
    </div>
  );
}

function Gallery() {
  const routes = isWindow ? (
    <Routes>
      <Route path="/apps/window/arc/:name" element={<AppWindowPage />} />
      <Route path="/apps/window/project/:projectId/:name" element={<AppWindowPage />} />
    </Routes>
  ) : isPage ? (
    // The page registers its help with the side chat, which the gallery stands in for.
    <SiteAssistContext.Provider value={{ register: () => () => undefined } as never}>
      {/* As the app's layout gives its pages, the page fills the window's height. */}
      <div className="relative h-screen">
        <Routes>
          <Route path="/apps/arc/:name" element={<AppPage />} />
          <Route path="/apps/project/:projectId/:name" element={<AppPage />} />
        </Routes>
        {/* A stand-in for the status corner at the page's top right (ShellCorner, PhoneCorner): the real slot the page
            draws its control into, before a stand-in bell, where the shell puts them. */}
        <div className="pointer-events-auto absolute right-3 top-3 z-10 flex items-center gap-2" data-gallery-corner>
          <div ref={setCornerPageSlot} data-shell-corner-page-slot className="contents" />
          <span className="shell-float flex h-8 w-8 items-center justify-center text-foreground" aria-hidden data-gallery-bell>
            <Bell className="h-4 w-4" />
          </span>
        </div>
      </div>
    </SiteAssistContext.Provider>
  ) : (
    <Routes>
      <Route path="*" element={<PanelPlace />} />
    </Routes>
  );
  const inside = (
    <>
      <ThemeHook />
      {/* As App.tsx mounts it in its router: what an app's own window asks this window to open. */}
      <AppWindowOpenListener />
      <ProjectProvider>
        <ProjectHook />
        {routes}
      </ProjectProvider>
    </>
  );
  return (
    <ThemeProvider attribute="class" defaultTheme="light" storageKey={THEME_KEY}>
      <GatewayContext.Provider value={gateway}>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            {isWindow ? (
              <BrowserRouter future={{ v7_relativeSplatPath: true }}>{inside}</BrowserRouter>
            ) : (
              <MemoryRouter
                future={{ v7_relativeSplatPath: true }}
                initialEntries={[isPage ? `${appPageHref(appAddress(APP_NAME, APP_PROJECT))}?chat=${encodeURIComponent(ROOT_CHAT)}` : chatPathForSessionKey(ROOT_CHAT)]}
              >
                {inside}
              </MemoryRouter>
            )}
          </TooltipProvider>
        </QueryClientProvider>
      </GatewayContext.Provider>
    </ThemeProvider>
  );
}

// No StrictMode: as `main.tsx` renders the app, so each place opens its app once, as it does for the person.
// As main.tsx does before anything renders: the browser offers an install once, early (A-1124-17).
listenForInstallOffer();
createRoot(document.getElementById("root") as HTMLElement).render(<Gallery />);
requestAnimationFrame(() => requestAnimationFrame(() => document.body.setAttribute("data-gallery-ready", "true")));

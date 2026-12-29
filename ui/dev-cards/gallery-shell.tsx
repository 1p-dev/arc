/**
 * The shell gallery (private-repo/1p/plans/ui-shell/, Phase 3, Phase 4 and B14): the real desktop sidebar (`Sidebar.tsx`: the one
 * top-left icon, the title row, the project row, the nav, the real chat list, the person's card and its account panel)
 * beside the page column as `Layout.tsx` frames it today (the floating search pill's layer and the status corner's
 * layer with its anchor), over a fake gateway that answers every read with fixture data. Nothing here ships; it sits
 * outside the app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-shell.html`.
 * `ui/e2e/shell-sidebar-peek.spec.ts` drives it and `gallery-shell.shoot.mjs` shoots it.
 *
 * Two pages, each at the route the app gives it, so the corner shows what it shows there:
 * - the landing (`/`): a stand-in for the new-chat page's greeting, under the search pill, with the full corner (B33);
 * - a chat (`/chat/agent/main/chat-2`, the fixture list's "Pottery studio timetable"): the real `Thread` with the
 *   fixture thread (gallery-shell-thread.tsx, shared with the phone gallery) inside the page column, as
 *   ChatArtifactWorkspace mounts it on the desktop, with the real `ChatHeaderControls` in its top-left slot
 *   (information and the actions ⋮; Share and the Chat settings gear in the strip beside the input, or in the ⋮ where
 *   the thread is under 875px wide). The thread reads the sidebar's state itself (`useSidebarCollapse`), so the
 *   controls stand 16px in while the sidebar is pinned and right of the one sidebar icon while it is hidden or peeking
 *   (B34), exactly as in the app. No pill on a chat (B6); the corner is full on a chat route (B33).
 *
 * The corner shows the B44 defaults over the fixtures: 3 running agents and 2 running jobs (both "whenActive", B43; the
 * jobs segment carries the spinning count, B67), the provider status (three accounts, "3 ok") and the resources
 * readout, then the bell and the chevron.
 *
 * Query parameters:
 * - `page=landing|chat|new`: which page the column shows (default `landing`). `new` is the new chat page with the real
 *   Thread, empty and centred, a stand-in greeting, and the page's own control, the Chat settings gear alone
 *   (`NewChatControls`), in the top-left slot as ChatArtifactWorkspace hands it over: beside the input where the thread
 *   has room, on its own pill at the top left where it has not. `settings=<page>` opens its modal too.
 * - `state=pinned|hidden|peek|account|corner`: how the shell starts. `pinned` (the default) and `hidden` seed the
 *   browser's remembered choice (`aa:sidebarHidden`, B8); `peek` starts hidden and shows the sidebar over the page as
 *   a rest on the icon would (the real controller then owns it: a pointer leaving the sidebar's box closes it);
 *   `account` starts pinned with the account panel open; `corner` starts pinned with the corner's chevron menu ("Show in
 *   this corner") open. Both menus are opened as a press opens them.
 * - `list=<px>`: the chat list's width, as if dragged to it; without it the default.
 * - `theme=dark`.
 * - `chats=0`: an empty chat list (the first-run look).
 * - `pictures=1`: some chats have a picture of their own or several agents, and the unread counts are known.
 * - `newer=<n>`: n more chats from the last minutes, so that the open chat starts below the list's fold.
 * - `projects=<n>`: n more projects after the two, so the project picker's list scrolls.
 * - `controls=0`: no control strip (for shots).
 * - `call=1`: a telephone call live on the chat, so the "Live call" badge leads its top-left pill.
 * - `shared=1`: the chat shares, so its Share control is red; `&requests=<n>` gives it n join requests waiting.
 * - `readonly=1`: the chat is a transcript nobody can write in (its note in place of the composer).
 * - `settings=<tab>`: the chat's address carries `?settings=<tab>`, which opens the "Chat settings" modal on that tab.
 *
 * The control strip at the bottom right sets the same five states live and switches the page (a reload with
 * `?page=`). "Peeking" lasts until the pointer moves off the sidebar's box, as the real controller decides (the strip
 * itself is off it). "Toast" raises an ordinary toast in the app's Toaster, which stands in the window's bottom-left
 * corner, over the sidebar (`ui/e2e/toast-first-frame.spec.ts` drives it).
 *
 * The gateway is a stand-in (`createShellGateway` in gallery-shell-gateway.ts, shared with the phone gallery's
 * drawer): the agents, projects, project members, the chat pages, Trash's count, the operator's card, the site's
 * settings, today's usage, the resources snapshot and the provider accounts are fixtures; everything else answers an
 * empty object, which every reader here treats as "nothing yet". The monitors the app starts elsewhere (agents in
 * GatewayProvider, projects in ProjectProvider) are started on this fake. The job counts are what Layout reads from
 * its header stats; here they are constants.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useMemo, type ReactNode } from "react";
import { GallerySessionKeyProvider } from "../src/components/assistant-ui/AgentRuntimeProvider";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import Thread from "../src/components/assistant-ui/thread";
import Sidebar from "../src/components/sidebar/Sidebar";
import { ShellSearch } from "../src/components/shell/ShellSearch";
import { useShellSearch } from "../src/components/shell/useShellSearch";
import { ShellCorner } from "../src/components/shell/ShellCorner";
import { isFullCornerRoute } from "../src/components/shell/useShellCorner";
import { Toaster, toast } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { GatewayContext } from "../src/gateway/store";
import { agentsMonitor } from "../src/monitors/instances";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import { ChatModelProvider } from "../src/contexts/ChatModelContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import {
  SIDEBAR_HIDDEN_STORAGE_KEY,
  SIDEBAR_WIDTH_STORAGE_KEY,
  SidebarCollapseProvider,
  useSidebarCollapse,
} from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { chatPathForSessionKey } from "../src/lib/chat-routes";
import { usePanelsOpen } from "../src/lib/panels-open-store";
import { createShellGateway, galleryBell, galleryExtraProjects, publishGallerySay } from "./gallery-shell-gateway";
import { ChatHeaderControls } from "../src/components/assistant-ui/thread/ChatHeaderControls";
import { NewChatControls } from "../src/components/assistant-ui/thread/NewChatControls";
import { GALLERY_SESSION_KEY, GalleryChat, createGalleryThreads, gallerySharing, publishGalleryCall } from "./gallery-shell-thread";

type ShellState = "pinned" | "hidden" | "peek" | "account" | "corner";
type ShellPage = "landing" | "chat" | "new";

const STATES: readonly ShellState[] = ["pinned", "hidden", "peek", "account", "corner"];

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const requested = params.get("state");
const initialState: ShellState = STATES.find((state) => state === requested) ?? "pinned";
const pageParam = params.get("page");
const page: ShellPage = pageParam === "chat" || pageParam === "new" ? pageParam : "landing";
const withChats = params.get("chats") !== "0";
const withControls = params.get("controls") !== "0";
const readOnly = params.get("readonly") === "1";
const settings = params.get("settings");
document.documentElement.classList.toggle("dark", theme === "dark");
if (params.get("call") === "1") publishGalleryCall();

// The remembered choice is what the provider reads on mount (B8); the gallery
// is its own origin on the dev server, so nothing of the app's is touched.
try {
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, initialState === "hidden" || initialState === "peek" ? "1" : "0");
  const listWidth = params.get("list");
  if (listWidth) localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, listWidth);
  else localStorage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
} catch {
  /* a blocked store: the sidebar starts pinned */
}

/* ---------- fixtures ---------- */

// The fixtures and the stand-in gateway are shared with the phone gallery's drawer (gallery-shell-gateway.ts).
const gateway = createShellGateway({ chats: withChats, newerChats: Number(params.get("newer")) || 0, pictures: params.get("pictures") === "1", sharing: gallerySharing(params), projects: galleryExtraProjects(params), bell: galleryBell(params) });
publishGallerySay(gateway);
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** The chat page's chat: the fixture list's "Pottery studio timetable", the conversation the fixture thread is. */
const CHAT_SESSION_KEY = GALLERY_SESSION_KEY;
const SETTINGS_QUERY = settings === null ? "" : `?settings=${encodeURIComponent(settings)}`;
const INITIAL_ENTRY = page === "chat"
  ? `${chatPathForSessionKey(CHAT_SESSION_KEY)}${SETTINGS_QUERY}`
  : page === "new"
    ? `/${SETTINGS_QUERY}`
    : "/";
/** What Layout reads from its header stats (runsActive, scheduledTasksEnabled) for the corner. */
const ACTIVE_JOBS = 2;
const SCHEDULED_TASKS = 3;

/* ---------- the shell ---------- */

/**
 * Layout.tsx's page column as it is today: the search pill's zero-height row (wide screens; the landing only, B6),
 * the corner's zero-height layer against the column's top with its anchor 10px down on a chat route without tabs and
 * centred on the pages' header band elsewhere (B49), then `<main>`. Chat surfaces sit flat on `bg-background`, as
 * Index.tsx paints them.
 */
function PageColumn({ children }: { children: ReactNode }) {
  const shellSearch = useShellSearch();
  const { pathname } = useLocation();
  const panelsOpen = usePanelsOpen();
  const fullCorner = isFullCornerRoute(pathname) && !panelsOpen;
  return (
    <div data-shell-page-column className="flex-1 flex flex-col min-w-0 relative">
      <div data-shell-search-layer className="pointer-events-none relative z-30 hidden h-0 shrink-0 lg:block">
        <div className="absolute inset-x-0 top-2.5">
          <ShellSearch model={shellSearch} />
        </div>
      </div>
      <div data-shell-corner-layer className="pointer-events-none absolute inset-x-0 top-0 z-30 h-0">
        <div
          data-shell-corner-anchor={fullCorner ? "full" : "bell"}
          className={
            fullCorner
              ? "absolute right-3 top-0 translate-y-2.5 transition-transform duration-200 ease-out motion-reduce:transition-none"
              : "absolute right-3 top-0 translate-y-2.5 md:translate-y-[var(--shell-bell-top)] transition-transform duration-200 ease-out motion-reduce:transition-none"
          }
        >
          <ShellCorner
            activeJobs={ACTIVE_JOBS}
            scheduledTasks={SCHEDULED_TASKS}
            {...(shellSearch.showPill && shellSearch.pillFits ? {} : { onSearch: shellSearch.openSearch })}
          />
        </div>
      </div>
      <main data-sidebar-page-surface className="flex-1 min-h-0 min-w-0 overflow-hidden relative z-10 outline-none">
        <div className="flex h-full w-full flex-col bg-background">{children}</div>
      </main>
    </div>
  );
}

/** A stand-in for the new-chat landing: the greeting, so the peeked sidebar has a page to float over. */
function Landing() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center text-center" style={{ padding: "0 24px 64px" }}>
      {/* Inline styles for the stand-in: dev-cards is outside tailwind's content globs, so only classes the app uses exist. */}
      <p
        className="font-display font-normal tracking-[-0.025em]"
        style={{ fontSize: "2.55rem", lineHeight: 1.02, color: "hsl(var(--foreground))" }}
      >
        Good afternoon, Ada.
      </p>
      <p className="text-muted-foreground" style={{ marginTop: 12, fontSize: 16 }}>
        What shall we do today?
      </p>
    </div>
  );
}

const THREADS = page === "chat" ? createGalleryThreads() : null;
const noop = () => {};

/**
 * The chat page: the real Thread with the fixture thread, as ChatArtifactWorkspace mounts it on the desktop with no
 * tabs open (its panel group's relative box, then the panel's flex column), the composer's providers around it as
 * Index.tsx and AgentRuntimeProvider give them, the chat's real controls in its top-left slot as ChatArtifactWorkspace
 * hands them over.
 */
function ChatPage() {
  const controls = useMemo(() => <ChatHeaderControls sessionKey={CHAT_SESSION_KEY} readOnly={readOnly} onOpenPreview={noop} />, []);
  if (!THREADS) return null;
  return (
    <VoiceSettingsProvider>
      <ChatModelProvider agentId="main">
        <GalleryChat messages={THREADS.long}>
          <MaybeSessionKey>
          <div className="relative h-full min-h-0 min-w-0 w-full overflow-hidden">
            <div className="flex h-full min-h-0 flex-col">
              <Thread
                topLeft={controls}
                readOnly={readOnly}
                placeholder="Write to Mai..."
                agentName="main"
                onForkAtMessage={noop}
                onDeleteMessage={noop}
                onRewindToMessage={noop}
              />
            </div>
          </div>
          </MaybeSessionKey>
        </GalleryChat>
      </ChatModelProvider>
    </VoiceSettingsProvider>
  );
}

/**
 * With `cache=` (the end-of-chat cache line, A-1126-39) the Thread is given the chat's session key, as the runtime
 * provider gives it in the app, so the line reads the gateway's answer for its state. Without it, nothing changes.
 */
function MaybeSessionKey({ children }: { children: ReactNode }) {
  if (!params.get("cache")) return <>{children}</>;
  return <GallerySessionKeyProvider sessionKey={CHAT_SESSION_KEY}>{children}</GallerySessionKeyProvider>;
}

/** The new chat page: the real Thread with no messages, centred as Index.tsx has it on a desktop, and its one control. */
function NewChatPage() {
  const controls = useMemo(() => <NewChatControls agentId="main" />, []);
  return (
    <VoiceSettingsProvider>
      <ChatModelProvider agentId="main">
        <GalleryChat messages={[]}>
          <div className="relative h-full min-h-0 min-w-0 w-full overflow-hidden">
            <div className="flex h-full min-h-0 flex-col">
              <Thread
                topLeft={controls}
                centerOnEmpty
                welcomeMessage={
                  <div className="w-full pb-10 text-center">
                    <p
                      className="font-display font-normal tracking-[-0.025em]"
                      style={{ fontSize: "2.55rem", lineHeight: 1.02, color: "hsl(var(--foreground))" }}
                    >
                      How can Mai help today?
                    </p>
                  </div>
                }
                placeholder="Write to Mai..."
                agentName="main"
              />
            </div>
          </div>
        </GalleryChat>
      </ChatModelProvider>
    </VoiceSettingsProvider>
  );
}

/**
 * Opens a Radix menu as a press on its trigger does: Radix opens a menu on the primary button's pointerdown, and a
 * pointer open (unlike Enter) leaves no row highlighted, as the mock draws it.
 */
function pressOpen(selector: string) {
  const trigger = document.querySelector<HTMLElement>(selector);
  trigger?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
}

/** The account panel, from the person's card: a dialog, which opens on the click a press makes. */
const openAccountMenu = () => document.querySelector<HTMLElement>('[data-app-rail-card] [aria-haspopup="dialog"]')?.click();
/** The corner's "Show in this corner" menu, from its chevron. */
const openCornerMenu = () => pressOpen("[data-shell-corner-chevron]");

/** Applies `?state=` once the shell is up, and the control strip's buttons after. */
function StateControls() {
  const { hidden, peeking, setHidden, setPeeking } = useSidebarCollapse();
  useEffect(() => {
    if (initialState === "peek") setPeeking(true);
    const open = initialState === "account" ? openAccountMenu : initialState === "corner" ? openCornerMenu : null;
    if (open) {
      const timer = window.setTimeout(open, 50);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [setPeeking]);
  if (!withControls) return null;
  const button = (label: string, active: boolean, onClick: () => void) => (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      style={{
        height: 28,
        padding: "0 10px",
        borderRadius: 8,
        fontSize: 12,
        fontWeight: 500,
        color: active ? "hsl(var(--primary-foreground))" : "hsl(var(--foreground))",
        background: active ? "hsl(var(--primary))" : "hsl(var(--muted))",
      }}
    >
      {label}
    </button>
  );
  const goToPage = (next: ShellPage) => {
    const search = new URLSearchParams(window.location.search);
    search.set("page", next);
    window.location.search = search.toString();
  };
  return (
    <div
      data-gallery-controls
      style={{ position: "fixed", right: 12, bottom: 12, zIndex: 60, display: "flex", gap: 6 }}
    >
      {button("Landing", page === "landing", () => goToPage("landing"))}
      {button("Chat", page === "chat", () => goToPage("chat"))}
      {button("New chat", page === "new", () => goToPage("new"))}
      <span aria-hidden="true" style={{ width: 6 }} />
      {button("Pinned", !hidden, () => setHidden(false))}
      {button("Hidden", hidden && !peeking, () => setHidden(true))}
      {button("Peeking", hidden && peeking, () => {
        setHidden(true);
        setPeeking(true);
      })}
      {button("Account panel", false, () => {
        setHidden(false);
        window.setTimeout(openAccountMenu, 0);
      })}
      {button("Corner menu", false, () => {
        window.setTimeout(openCornerMenu, 0);
      })}
      <span aria-hidden="true" style={{ width: 6 }} />
      {button("Toast", false, () => {
        toast.success("Settings saved");
      })}
    </div>
  );
}

function Shell() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <div className="flex flex-col bg-background text-foreground overflow-clip" style={{ height: "100dvh" }}>
      {/* Layout.tsx's shell row: the box the hidden sidebar slides out of and the one icon floats over. It clips and
          never scrolls (B46). */}
      <div className="relative flex flex-1 min-h-0 overflow-clip">
        <Sidebar />
        <PageColumn>{page === "chat" ? <ChatPage /> : page === "new" ? <NewChatPage /> : <Landing />}</PageColumn>
      </div>
      <StateControls />
      {/* The app's Toaster, as App.tsx mounts it. */}
      <Toaster />
    </div>
  );
}

function Page() {
  return (
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={[INITIAL_ENTRY]}>
              <SiteSettingsProvider>
                <OperatorIdentityProvider>
                  <ProjectProvider>
                    <SessionProvider>
                      <TrashActionProvider>
                        <HeaderSearchProvider>
                          <SidebarCollapseProvider>
                            <Shell />
                          </SidebarCollapseProvider>
                        </HeaderSearchProvider>
                      </TrashActionProvider>
                    </SessionProvider>
                  </ProjectProvider>
                </OperatorIdentityProvider>
              </SiteSettingsProvider>
            </MemoryRouter>
          </TooltipProvider>
        </SiteAssistProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);

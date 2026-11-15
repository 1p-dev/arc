/**
 * The shell-phone gallery (private-repo/1p/plans/ui-cards/, DECISIONS 97): the real chat thread (`Thread.tsx`:
 * its scroll viewport, the floating chat controls' slot, the reply footers, the "Start of reply" and jump pills and
 * the composer) inside a stand-in for the app shell around it (`Layout.tsx`'s phone lane, its `<main>` padding with the
 * bottom tab bar on a phone, and `pages/Index.tsx`'s page wash), fed by an assistant-ui external store. Nothing here
 * ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-shell-phone.html`. `ui/e2e/mobile-thread-bands.spec.ts` drives it.
 *
 * Query parameters:
 * - `thread=long|short|new`: a thread taller than any phone, ending on a long reply with a long footer (the default),
 *   one exchange that fits, or the new chat page: no messages yet, a stand-in greeting, and the page's own control,
 *   the Chat settings gear alone (`NewChatControls`), in the lane's middle as ChatArtifactWorkspace hands it over.
 * - `theme=dark`.
 * - `controls=0`: no chat controls (a chat with no session key, the Bootstrap gate).
 * - `call=1`: a telephone call live on the chat, so the "Live call" badge leads the controls in the lane's middle.
 * - `shared=1`: the chat shares, so the ⋮ wears Share's red mark; `&requests=<n>` gives it n join requests waiting.
 * - `readonly=1`: the chat is a transcript nobody can write in (its note in place of the composer).
 * - `model=<provider/id>`: the replies' model (default `anthropic/claude-opus-4-6`), for a footer with a long name.
 * - `when=old`: every message three days old, so a footer's time carries its date ("9:41 AM (Oct 9)") and leaves the
 *   model and usage a narrower line.
 * - `rounds=<n>`: how many round widgets the lane's corner stand-in shows before its bell and chevron (default 2, a
 *   phone's provider status and resources), so a corner wide enough to reach the chat controls can be set up.
 * - `drawer=1`: the real phone drawer in place of the sidebar icon's stand-in, as Layout.tsx mounts it: the icon is
 *   `SidebarToggle`, the drawer's trigger, and `MobileSidebarDrawer` brings its left-edge swipe region and the real
 *   sidebar, read from the shell gallery's stand-in gateway (gallery-shell-gateway.ts). The gateway and the providers
 *   the sidebar reads are scoped to the drawer, so the thread keeps its own. Lane shell-swipe swipes it open and shut.
 *   `projects=<n>` gives its project picker n more projects after the two, so the list scrolls.
 * - `app=installed`: `<html>` carries the installed app's class (lib/installed-app.ts, as main.tsx sets it), so
 *   index.css makes `#root` the fixed page it is in the installed app (#873).
 *
 * The app's Toaster is mounted; a `gallery:toast` event on the window raises an ordinary toast, so nothing of the
 * gallery's own shows on the screen for it (`ui/e2e/toast-first-frame.spec.ts`).
 *
 * The composer is the real one: type into it (a focused field is the keyboard open, so the shell drops the tab bar, as
 * Layout.tsx does) and shrink the window by the keyboard's height to emulate a phone with its keyboard up.
 *
 * The fixture thread and its runtime are shared with the desktop shell gallery's chat page (gallery-shell-thread.tsx).
 * The chat's controls are the real `ChatHeaderControls` in the lane's middle (information and the actions ⋮, which on
 * a phone also holds Share and the Chat settings gear), as ChatArtifactWorkspace hands them to the thread. They read
 * the session, project, folder and share stores, so they sit in the drawer's stand-in gateway and providers
 * (GatewayScope); the thread keeps its own.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Activity, Bell, ChevronDown, PanelLeft } from "lucide-react";
import "../src/index.css";
import Thread from "../src/components/assistant-ui/thread";
import { useIsMobile } from "../src/hooks/use-mobile";
import { useKeyboardOpen } from "../src/hooks/use-keyboard-open";
import { SHELL_PHONE_ROW_CLEAR_PX, SHELL_PHONE_ROW_PX } from "../src/components/shell/usePhoneShellRow";
import { PhoneLaneSlotContext, usePhoneLaneCornerLean } from "../src/components/shell/phone-lane";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { ChatModelProvider } from "../src/contexts/ChatModelContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { Toaster, toast } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import MobileSidebarDrawer from "../src/components/mobile/MobileSidebarDrawer";
import { SidebarToggle } from "../src/components/sidebar/SidebarToggle";
import { GatewayContext } from "../src/gateway/store";
import { agentsMonitor } from "../src/monitors/instances";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import { SidebarCollapseProvider } from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { INSTALLED_APP_CLASS } from "../src/lib/installed-app";
import { createShellGateway, galleryExtraProjects } from "./gallery-shell-gateway";
import { ChatHeaderControls } from "../src/components/assistant-ui/thread/ChatHeaderControls";
import { NewChatControls } from "../src/components/assistant-ui/thread/NewChatControls";
import { GALLERY_SESSION_KEY, GalleryChat, createGalleryThreads, gallerySharing, publishGalleryCall } from "./gallery-shell-thread";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const threadParam = params.get("thread");
const threadKind = threadParam === "short" || threadParam === "new" ? threadParam : "long";
const withControls = params.get("controls") !== "0";
const ROUNDS = Math.max(0, Math.min(6, Number(params.get("rounds") ?? 2) || 0));
const withDrawer = params.get("drawer") === "1";
const readOnly = params.get("readonly") === "1";
if (params.get("call") === "1") publishGalleryCall();
document.documentElement.classList.toggle("dark", theme === "dark");
document.documentElement.classList.toggle(INSTALLED_APP_CLASS, params.get("app") === "installed");

/** The fixture thread (gallery-shell-thread.tsx): `?model=` names the replies' model, `?when=old` dates them. */
const THREADS = createGalleryThreads({ model: params.get("model"), when: params.get("when") });

/**
 * The lane's status corner (ShellCorner on a phone): `rounds` round widgets, the bell and the chevron, giving way to
 * the chat controls through the real hook (usePhoneLaneCornerLean), so it keeps only the bell and the chevron where
 * its full set would reach them (private-repo/1p/plans/ui-shell/, B48). Drawn, not live: the real one reads the gateway.
 */
function CornerStandIn() {
  const rootRef = useRef<HTMLDivElement>(null);
  const keys = Array.from({ length: ROUNDS }, (_, i) => `round-${i}`);
  const lean = usePhoneLaneCornerLean(rootRef, keys.join(" "));
  const round = "shell-float flex h-8 w-8 shrink-0 items-center justify-center text-muted-foreground";
  return (
    <div
      ref={rootRef}
      data-shell-corner-root
      data-shell-corner-lean={lean ? "" : undefined}
      className="pointer-events-auto flex items-center gap-2"
    >
      {lean ? null : keys.map((key) => (
        <span key={key} data-corner-round className={round}>
          <Activity className="h-4 w-4" strokeWidth={1.75} />
        </span>
      ))}
      <span data-corner-bell className={round}>
        <Bell className="h-4 w-4" strokeWidth={1.75} />
      </span>
      <span data-corner-chevron className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground">
        <ChevronDown className="h-4 w-4" strokeWidth={1.75} />
      </span>
    </div>
  );
}

const drawerGateway = createShellGateway({ sharing: gallerySharing(params), projects: galleryExtraProjects(params) });
const drawerQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** The stand-in gateway and the providers the sidebar and the chat's controls read (the shell gallery's stack). */
function GatewayScope({ children }: { children: ReactNode }) {
  return (
    <GatewayContext.Provider value={drawerGateway}>
      <QueryClientProvider client={drawerQueryClient}>
        <SiteAssistProvider>
          <SiteSettingsProvider>
            <OperatorIdentityProvider>
              <ProjectProvider>
                <SessionProvider>
                  <TrashActionProvider>
                    <HeaderSearchProvider>
                      <SidebarCollapseProvider>{children}</SidebarCollapseProvider>
                    </HeaderSearchProvider>
                  </TrashActionProvider>
                </SessionProvider>
              </ProjectProvider>
            </OperatorIdentityProvider>
          </SiteSettingsProvider>
        </SiteAssistProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  );
}

/** The gateway scope around the drawer, with the agents the sidebar lists. */
function DrawerScope({ children }: { children: ReactNode }) {
  useEffect(() => {
    agentsMonitor.start(drawerGateway);
    return () => agentsMonitor.stop();
  }, []);
  return <GatewayScope>{children}</GatewayScope>;
}

/** `?drawer=1`: Layout.tsx's phone drawer, its trigger at the sidebar icon's place, its edge region and its sidebar. */
function PhoneDrawer() {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <DrawerScope>
      <div data-sidebar-toggle-holder className="absolute left-3 top-2.5 z-50">
        <SidebarToggle ref={trigger} drawer={{ open, onOpen: () => setOpen(true) }} />
      </div>
      <MobileSidebarDrawer open={open} onOpenChange={setOpen} triggerRef={trigger} />
    </DrawerScope>
  );
}

/**
 * Layout.tsx's frame on a phone: no top bar (private-repo/1p/plans/ui-shell/, B1 as overturned), the floating row's lane with the
 * sidebar icon at the left, the corner at the right and, between them, the slot the chat's controls stand in (B48);
 * the page column starting below the lane; and `<main>` with the tab bar's room (none while the keyboard is open).
 */
function Shell({ children }: { children: ReactNode }) {
  const isMobile = useIsMobile();
  const keyboardOpen = useKeyboardOpen();
  const showBar = isMobile && !keyboardOpen;
  const [laneSlot, setLaneSlot] = useState<HTMLDivElement | null>(null);
  return (
    <PhoneLaneSlotContext.Provider value={isMobile ? laneSlot : null}>
    <div
      className="relative flex flex-col bg-background text-foreground"
      style={{ height: "100dvh", paddingTop: isMobile ? SHELL_PHONE_ROW_PX : undefined }}
    >
      {isMobile ? (
        <>
          {withDrawer ? (
            <PhoneDrawer />
          ) : (
            <span data-sidebar-toggle-holder className="shell-float absolute left-3 top-2.5 z-50 flex w-8 items-center justify-center text-muted-foreground">
              <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
            </span>
          )}
          <div
            ref={setLaneSlot}
            data-shell-phone-lane-slot
            className="pointer-events-none absolute top-2.5 z-50 flex h-8 items-center"
            style={{ left: SHELL_PHONE_ROW_CLEAR_PX }}
          />
          <div className="pointer-events-none absolute right-3 top-2.5 z-30">
            <CornerStandIn />
          </div>
        </>
      ) : null}
      {/* Inline styles for the stand-ins: dev-cards is outside tailwind's content globs, so only classes the app uses exist. */}
      <main
        className="relative z-10 min-h-0 min-w-0 flex-1 overflow-hidden"
        style={{ paddingBottom: !isMobile ? undefined : keyboardOpen ? "0px" : "calc(env(safe-area-inset-bottom) + 64px)" }}
      >
        <div className="page-backdrop flex h-full w-full flex-col bg-background">{children}</div>
      </main>
      {showBar ? (
        <nav
          aria-label="Tabs"
          className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-background text-xs text-muted-foreground"
          style={{ height: 64, display: "flex", alignItems: "center", justifyContent: "space-around" }}
        >
          {/* BottomTabBar's three tabs: Automations folded into Dashboard, which Home lights (private-repo/1p/plans/ui-shell/ B65). */}
          <span>Chat</span>
          <span>Home</span>
          <span>Admin</span>
        </nav>
      ) : null}
    </div>
    </PhoneLaneSlotContext.Provider>
  );
}

/** The app's Toaster, as App.tsx mounts it; a `gallery:toast` event on the window raises a toast. */
function GalleryToaster() {
  useEffect(() => {
    const raise = () => {
      toast.success("Settings saved");
    };
    window.addEventListener("gallery:toast", raise);
    return () => window.removeEventListener("gallery:toast", raise);
  }, []);
  return <Toaster />;
}

const noop = () => {};

/** A stand-in for the new chat page's greeting (Index.tsx's hero), so `thread=new` reads as that page. */
function NewChatGreeting() {
  return (
    <div className="w-full px-3 pb-10 text-center" style={{ paddingTop: "15vh" }}>
      <p className="font-display font-normal tracking-[-0.025em]" style={{ fontSize: "1.85rem", lineHeight: 1.06, color: "hsl(var(--foreground))" }}>
        How can Mai help today?
      </p>
    </div>
  );
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Page() {
  const isMobile = useIsMobile();
  const controls = useMemo(
    () => (!withControls
      ? undefined
      : threadKind === "new"
        ? <GatewayScope><NewChatControls agentId="main" /></GatewayScope>
        : <GatewayScope><ChatHeaderControls sessionKey={GALLERY_SESSION_KEY} readOnly={readOnly} onOpenPreview={noop} /></GatewayScope>),
    [],
  );
  return (
    <QueryClientProvider client={queryClient}>
    <VoiceSettingsProvider>
    <TooltipProvider>
    <MemoryRouter>
      {/* The composer reads the session (useStartAgentChat), which reads the project scope: the real providers, over a
          gateway that never connects. */}
      <ProjectProvider>
        <SessionProvider>
          <ChatModelProvider agentId="main">
          <Shell>
            <GalleryChat messages={threadKind === "new" ? [] : threadKind === "short" ? THREADS.short : THREADS.long}>
              {/* ChatArtifactWorkspace's two mounts: `compact` on a phone, the plain desktop thread otherwise. */}
              <Thread
                compact={isMobile}
                topLeft={controls}
                readOnly={readOnly}
                placeholder="Write to Mai..."
                welcomeMessage={threadKind === "new" ? <NewChatGreeting /> : undefined}
                onForkAtMessage={noop}
                onDeleteMessage={noop}
                onRewindToMessage={noop}
              />
            </GalleryChat>
          </Shell>
          <GalleryToaster />
          </ChatModelProvider>
        </SessionProvider>
      </ProjectProvider>
    </MemoryRouter>
    </TooltipProvider>
    </VoiceSettingsProvider>
    </QueryClientProvider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);

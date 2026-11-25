/**
 * The shell-phone gallery (private-repo/1p/plans/ui-cards/, DECISIONS 97): the real chat thread (`Thread.tsx`:
 * its scroll viewport, the floating chat controls' slot, the reply footers, the "Start of reply" and jump pills and
 * the composer) inside the phone's real frame (mobile/PhoneFrame, as PhoneShell draws it on a phone, with stand-ins
 * in its rows) and `pages/Index.tsx`'s page wash, fed by an assistant-ui external store. Nothing here ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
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
 * - The corner is the real one (ShellCorner, the bell alone on a phone: mobile shell section 04), read from the shell
 *   gallery's stand-in gateway with two jobs running. `alert=1` signs a provider out, so the bell is red; `notices=1`
 *   puts a notice in it; `bell=open` opens its sheet, and `bell=providers` its provider status in the sheet's place.
 * - `drawer=1`: the real phone Menu in place of the sidebar icon's stand-in, as PhoneShell mounts it: the icon is
 *   `SidebarToggle`, the drawer's trigger, and `PhoneMenu` brings its left-edge swipe region and the real
 *   sidebar, read from the shell gallery's stand-in gateway (gallery-shell-gateway.ts). The gateway and the providers
 *   the sidebar reads are scoped to the drawer, so the thread keeps its own. Lane shell-swipe swipes it open and shut.
 *   `projects=<n>` gives its project picker n more projects after the two, so the list scrolls.
 * - `app=installed`: `<html>` carries the installed app's class (lib/installed-app.ts, as main.tsx sets it), as in
 *   the installed app; the frame holds the phone's room there too (mobile/phone-shell.css).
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
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { MessageSquareText, MoreHorizontal, PanelLeft } from "lucide-react";
import "../src/index.css";
import Thread from "../src/components/assistant-ui/thread";
import { useIsMobile } from "../src/hooks/use-mobile";
import { useKeyboardOpen } from "../src/hooks/use-keyboard-open";
import { SHELL_PHONE_ROW_PX } from "../src/components/shell/usePhoneShellRow";
import { PhoneLaneSlotContext } from "../src/components/shell/phone-lane";
import { ShellCorner } from "../src/components/shell/ShellCorner";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { ChatModelProvider } from "../src/contexts/ChatModelContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { Toaster, toast } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import PhoneMenu from "../src/mobile/PhoneMenu";
import { PhoneFrame } from "../src/mobile/PhoneFrame";
import { TopRow } from "../src/mobile/TopRow";
import { useCornerPageSlot } from "../src/components/shell/corner-page-slot";
import { BOTTOM_BAR_ROW_PX } from "../src/mobile/BottomBar";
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
import { createShellGateway, galleryBell, galleryExtraProjects } from "./gallery-shell-gateway";
import { ChatHeaderControls } from "../src/components/assistant-ui/thread/ChatHeaderControls";
import { NewChatControls } from "../src/components/assistant-ui/thread/NewChatControls";
import { GALLERY_SESSION_KEY, GalleryChat, createGalleryThreads, gallerySharing, publishGalleryCall } from "./gallery-shell-thread";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const threadParam = params.get("thread");
const threadKind = threadParam === "short" || threadParam === "new" ? threadParam : "long";
const withControls = params.get("controls") !== "0";
const bellView = params.get("bell");
// `pagecontrol=1`: a page that draws its own control into the corner beside the bell (an app's menu on its page,
// corner-page-slot.ts), with a button in the assistant's place before the corner, as PhoneShell passes AssistButton to
// TopRow. A stand-in of the same size and look: the real one draws nothing on a chat route, which this gallery is.
const withPageControl = params.get("pagecontrol") === "1";
const withDrawer = params.get("drawer") === "1";
const readOnly = params.get("readonly") === "1";
if (params.get("call") === "1") publishGalleryCall();
document.documentElement.classList.toggle("dark", theme === "dark");
document.documentElement.classList.toggle(INSTALLED_APP_CLASS, params.get("app") === "installed");

/** The fixture thread (gallery-shell-thread.tsx): `?model=` names the replies' model, `?when=old` dates them. */
const THREADS = createGalleryThreads({ model: params.get("model"), when: params.get("when") });

/**
 * The real status corner, as Layout mounts it on a phone: the bell alone, its sheet holding the notifications and the
 * corner's readouts as rows. `bell=open` presses the bell once it is drawn, and `bell=providers` then the provider
 * status row, so a shot can catch the sheet and its nested panel.
 */
/** AssistButton's look (mobile/AssistButton.tsx), for the place TopRow gives it. */
function GalleryAssistButton() {
  return (
    <button
      type="button"
      data-phone-assist-button
      aria-label="Ask about App"
      className="shell-backed pointer-events-auto relative flex h-8 w-8 items-center justify-center rounded-full [corner-shape:round] bg-card text-muted-foreground shadow-raised"
    >
      <MessageSquareText className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
    </button>
  );
}

/** A page's own control in the corner's slot, drawn as AppView draws the app menu there: one of the round controls. */
function GalleryPageControl() {
  const slot = useCornerPageSlot();
  if (!slot) return null;
  return createPortal(
    <button type="button" data-gallery-page-control aria-label="Live arc: app menu" className="shell-float group flex w-8 items-center justify-center text-foreground">
      <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
    </button>,
    slot,
  );
}

function GalleryCorner() {
  useEffect(() => {
    if (!bellView) return;
    // StrictMode runs this twice in development: each run clears its own timers, so the bell is pressed once.
    const timers = new Set<number>();
    const press = (selector: string, then?: () => void) => {
      const timer = window.setInterval(() => {
        const target = document.querySelector<HTMLElement>(selector);
        if (!target) return;
        window.clearInterval(timer);
        timers.delete(timer);
        target.click();
        then?.();
      }, 100);
      timers.add(timer);
    };
    press("[data-shell-bell]", () => {
      if (bellView === "providers") press("[data-bell-readout='providers']");
    });
    return () => {
      for (const timer of timers) window.clearInterval(timer);
    };
  }, []);
  return (
    <GatewayScope>
      <ShellCorner activeJobs={2} scheduledTasks={1} />
    </GatewayScope>
  );
}

const drawerGateway = createShellGateway({ sharing: gallerySharing(params), projects: galleryExtraProjects(params), bell: galleryBell(params) });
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

/**
 * The phone's frame (mobile/PhoneFrame, as PhoneShell draws it): the clock's room, the top row with the sidebar icon
 * at the left, the corner at the right and, between them, the slot the chat's controls stand in (B48); the page; and
 * the bottom bar's row, closed while the keyboard is open. The bar is a stand-in for BottomBar (its three tabs), at
 * its 52px. With `?drawer=1` the icon is `SidebarToggle`, the Menu's trigger, and `PhoneMenu` brings its left-edge
 * swipe region and the real sidebar, read from the shell gallery's stand-in gateway; the gateway and the providers the
 * sidebar reads are scoped to the Menu, so the thread keeps its own. A desktop width has no frame: the page alone.
 */
function Shell({ children }: { children: ReactNode }) {
  const isMobile = useIsMobile();
  const keyboardOpen = useKeyboardOpen();
  const [laneSlot, setLaneSlot] = useState<HTMLDivElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  // Inline styles for the stand-ins: dev-cards is outside tailwind's content globs, so only classes the app uses exist.
  const page = (
    <main className="relative z-10 min-h-0 min-w-0 flex-1 overflow-hidden">
      <div className="page-backdrop flex h-full w-full flex-col bg-background">{children}</div>
    </main>
  );
  if (!isMobile) {
    return <div className="relative flex flex-col bg-background text-foreground" style={{ height: "100dvh" }}>{page}</div>;
  }
  const toggle = withDrawer ? (
    <SidebarCollapseProvider>
      <SidebarToggle ref={trigger} drawer={{ open: menuOpen, onOpen: () => setMenuOpen(true) }} />
    </SidebarCollapseProvider>
  ) : (
    <span className="shell-float flex w-8 items-center justify-center text-muted-foreground">
      <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
    </span>
  );
  return (
    <PhoneLaneSlotContext.Provider value={laneSlot}>
      {withPageControl ? <GalleryPageControl /> : null}
      <div className="text-foreground">
        <PhoneFrame
          headRowsPx={SHELL_PHONE_ROW_PX}
          topRow={
            <TopRow toggle={toggle} onLaneSlot={setLaneSlot} assist={withPageControl ? <GalleryAssistButton /> : undefined} corner={<GalleryCorner />} />
          }
          edge={withDrawer ? (
            <DrawerScope>
              <PhoneMenu open={menuOpen} onOpenChange={setMenuOpen} triggerRef={trigger} />
            </DrawerScope>
          ) : null}
          bar={(
            <nav
              aria-label="Tabs"
              className="absolute inset-x-0 top-0 border-t border-border bg-background pb-safe-bottom text-xs text-muted-foreground"
            >
              {/* BottomBar's three tabs: Automations folded into Dashboard, which Home lights (private-repo/1p/plans/ui-shell/ B65). */}
              <div style={{ height: BOTTOM_BAR_ROW_PX, display: "flex", alignItems: "center", justifyContent: "space-around" }}>
                <span>Chat</span>
                <span>Home</span>
                <span>Admin</span>
              </div>
            </nav>
          )}
          barOpen={!keyboardOpen}
          keyboardOpen={keyboardOpen}
        >
          {page}
        </PhoneFrame>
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

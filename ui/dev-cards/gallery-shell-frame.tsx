/**
 * The shell-frame gallery (private-repo/1p/plans/mobile-shell/, phase 2): the app's real `Layout` (the phone's
 * frame with its top strip, top row, page and bottom bar, the Menu, the assistant's button, the toasts; on a desktop the
 * sidebar, the Admin rail and the floating corner) around stand-in pages, over the shell galleries' stand-in gateway
 * (gallery-shell-gateway.ts). The pages are stand-ins built from the real `PageShell`, `PageHeader`, the tab strip and
 * the chat `Thread`, because the real pages read far more of the runtime than the stand-in gateway answers; only the
 * Inbox is the app's own page, over invented entries (gallery-shell-inbox.ts). Nothing
 * here ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-shell-frame.html`. `ui/e2e/mobile-frame.spec.ts` drives it and `gallery-shell-frame.shoot.mjs`
 * shoots it.
 *
 * Query parameters:
 * - `page=inbox|inbox-entry`: the Inbox, with nothing open or with its first entry open; `others=1` adds its third tab.
 * - `page=new|chat|home|accounts`: the new chat page (the default), an open chat with a long thread, Home (the
 *   Dashboard), or Admin's Accounts page, the page of Frank's screenshot: its assistant's button, its own tabs in the
 *   sticky header and a list long enough to scroll under it.
 * - `theme=dark`.
 * - `app=installed`: `<html>` carries the installed app's class, as main.tsx sets it (lib/installed-app.ts).
 * - `ios=1`: the page reports `navigator.standalone`, as an app added to an iPhone's Home Screen does, so the rules
 *   for its status bar apply: the floor under the clock (lib/installed-app.ts).
 * - `scrolled=1`: the Accounts page starts scrolled, so its sticky header stands over the list.
 * - `pictures=1`: some chats in the list have a picture of their own or several agents, and the unread counts are known.
 * - `voice=1`: the open chat is in a voice call, its panel (the orb, over the stand-in gateway's call that never
 *   connects) up and the bottom bar closed for it.
 *
 * The frame sizes itself from the screen as main.tsx has it (mobile/frame-height.ts): a spec gives the page an iPhone's
 * screen and insets before it loads, for either status-bar style an icon was added under.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useMemo, useRef, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { KeyRound, LayoutDashboard } from "lucide-react";
import "../src/index.css";
import Layout from "../src/components/Layout";
import PageShell from "../src/components/PageShell";
import { PageHeader } from "../src/components/PageHeader";
import { ResponsiveTab, ResponsiveTabHeader } from "../src/components/ui/responsive-tab-header";
import Thread from "../src/components/assistant-ui/thread";
import { ChatHeaderControls } from "../src/components/assistant-ui/thread/ChatHeaderControls";
import { NewChatControls } from "../src/components/assistant-ui/thread/NewChatControls";
import { Toaster } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { GatewayContext } from "../src/gateway/store";
import { agentsMonitor } from "../src/monitors/instances";
import { useIsMobile } from "../src/hooks/use-mobile";
import { chatPathForSessionKey } from "../src/lib/chat-routes";
import { INSTALLED_APP_CLASS, markStatusBar } from "../src/lib/installed-app";
import { markPhoneFrameHeight } from "../src/mobile/frame-height";
import { useGlobalVoiceSession } from "../src/contexts/VoiceSessionContext";
import { AdminSidebarProvider } from "../src/contexts/AdminSidebarContext";
import { ChatModelProvider } from "../src/contexts/ChatModelContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { PageSubtitleProvider } from "../src/contexts/PageSubtitleContext";
import { PresentationProvider } from "../src/contexts/PresentationContext";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import { VoiceSessionProvider } from "../src/contexts/VoiceSessionContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { SiteAssistProvider, SiteAssistRouteSync, useAssistDefinition } from "../src/site-assist/SiteAssistContext";
import { defineAssist } from "../src/site-assist/schema";
import SiteAssistButton from "../src/site-assist/SiteAssistButton";
import { DeferredSiteAssistPanel } from "../src/site-assist/DeferredSiteAssistPanel";
import Inbox from "../src/pages/Inbox";
import { createShellGateway } from "./gallery-shell-gateway";
import { GALLERY_INBOX_ENTRY_ID, withGalleryInbox } from "./gallery-shell-inbox";
import { GALLERY_SESSION_KEY, GalleryChat, createGalleryThreads } from "./gallery-shell-thread";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const PAGES = ["new", "chat", "home", "accounts", "inbox", "inbox-entry"] as const;
type GalleryPage = (typeof PAGES)[number];
const page: GalleryPage = PAGES.find((name) => name === params.get("page")) ?? "new";
document.documentElement.classList.toggle("dark", theme === "dark");
document.documentElement.classList.toggle(INSTALLED_APP_CLASS, params.get("app") === "installed");
if (params.get("ios") === "1") Object.defineProperty(window.navigator, "standalone", { value: true, configurable: true });
// What the status bar asks of the page, and the frame's height from the screen, as main.tsx marks them before the
// first render.
markStatusBar();
markPhoneFrameHeight();
const voiceCall = params.get("voice") === "1";

const ROUTES: Record<GalleryPage, string> = {
  new: "/",
  chat: chatPathForSessionKey(GALLERY_SESSION_KEY),
  home: "/dashboard",
  accounts: "/admin/accounts",
  inbox: "/inbox",
  "inbox-entry": `/inbox/${GALLERY_INBOX_ENTRY_ID}`,
};

const shellGateway = createShellGateway({ newerChats: Number(params.get("newer")) || 0, pictures: params.get("pictures") === "1" });
const gateway = page.startsWith("inbox") ? withGalleryInbox(shellGateway, params.get("others") === "1") : shellGateway;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const THREADS = createGalleryThreads();
const noop = () => {};

/** The chat pages as ChatArtifactWorkspace mounts them: `compact` on a phone, the plain thread on a desktop. */
function ChatStandIn({ fresh }: { fresh: boolean }) {
  const isMobile = useIsMobile();
  const { voiceMode, onVoiceCall, onVoiceEnd } = useGlobalVoiceSession("gallery-chat");
  useEffect(() => {
    if (voiceCall) onVoiceCall();
  }, [onVoiceCall]);
  const controls = useMemo(
    () => (fresh
      ? <NewChatControls agentId="main" />
      : <ChatHeaderControls sessionKey={GALLERY_SESSION_KEY} onOpenPreview={noop} />),
    [fresh],
  );
  return (
    <ChatModelProvider agentId="main">
      <GalleryChat messages={fresh ? [] : THREADS.long}>
        <div className="page-backdrop relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-background">
          <Thread
            compact={isMobile}
            topLeft={controls}
            centerOnEmpty={fresh && !isMobile}
            placeholder="Write to Mai..."
            agentName="main"
            voiceMode={voiceMode}
            onVoiceCall={onVoiceCall}
            onVoiceEnd={onVoiceEnd}
            welcomeMessage={fresh ? (
              <div className="w-full px-3 pb-10 text-center" style={{ paddingTop: isMobile ? "15vh" : undefined }}>
                <p
                  className="font-display font-normal tracking-[-0.025em]"
                  style={{ fontSize: isMobile ? "1.85rem" : "2.55rem", lineHeight: 1.06, color: "hsl(var(--foreground))" }}
                >
                  How can Mai help today?
                </p>
              </div>
            ) : undefined}
            onForkAtMessage={noop}
            onDeleteMessage={noop}
            onRewindToMessage={noop}
          />
        </div>
      </GalleryChat>
    </ChatModelProvider>
  );
}

/** A card of the stand-in pages: inline styles, since dev-cards is outside Tailwind's content globs. */
function Card({ title, line }: { title: string; line: string }) {
  return (
    <div className="rounded-lg bg-card" style={{ padding: 16, boxShadow: "var(--shadow-surface)" }}>
      <p className="text-sm font-medium text-foreground">{title}</p>
      <p className="text-xs text-muted-foreground" style={{ marginTop: 4 }}>{line}</p>
    </div>
  );
}

/** Home, the Dashboard: a page header and a column of cards. */
function HomeStandIn() {
  return (
    <PageShell pageHeader={<PageHeader icon={LayoutDashboard} title="Dashboard" description="Your agents, jobs and schedules at a glance" />}>
      <div style={{ display: "grid", gap: 12 }}>
        {["Agents", "Jobs", "Scheduled", "Flows", "Active agents", "Usage today"].map((title) => (
          <Card key={title} title={title} line="Nothing needs you right now." />
        ))}
      </div>
    </PageShell>
  );
}

const ACCOUNTS_ASSIST = defineAssist({
  id: "gallery-accounts",
  title: "Accounts",
  coverage: { level: "partial", notes: "The gallery's stand-in for Admin's Accounts page." },
  summary: "Admin → Accounts & Pools: the operator's accounts with AI providers.",
});

const ACCOUNTS = [
  ["Anthropic", "Claude subscription, signed in"],
  ["OpenAI", "ChatGPT subscription, signed in"],
  ["Google", "API key, pay per use"],
  ["OpenRouter", "API key, pay per use"],
  ["xAI", "API key, out of credits"],
  ["Mistral", "API key, pay per use"],
  ["Groq", "API key, pay per use"],
  ["DeepSeek", "API key, pay per use"],
  ["Moonshot", "API key, pay per use"],
  ["ElevenLabs", "API key, voices"],
] as const;

/** Admin's Accounts page, Frank's screenshot: the assistant's button, the page's tabs in the sticky header, a list. */
function AccountsStandIn() {
  useAssistDefinition(ACCOUNTS_ASSIST);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (params.get("scrolled") === "1" && scrollRef.current) scrollRef.current.scrollTop = 220;
  }, []);
  return (
    <PageShell
      scrollRef={scrollRef}
      stickyHeader={(
        <ResponsiveTabHeader>
          <ResponsiveTab active>All</ResponsiveTab>
          <ResponsiveTab>Subscriptions</ResponsiveTab>
          <ResponsiveTab>API keys</ResponsiveTab>
        </ResponsiveTabHeader>
      )}
      pageHeader={<PageHeader icon={KeyRound} title="Accounts" description="Your accounts with AI providers" />}
    >
      <div style={{ display: "grid", gap: 12 }}>
        {ACCOUNTS.map(([title, line]) => <Card key={title} title={title} line={line} />)}
      </div>
    </PageShell>
  );
}

function Ready({ children }: { children: ReactNode }) {
  useEffect(() => {
    agentsMonitor.start(gateway);
    let frame = 0;
    void document.fonts.ready.then(() => {
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => document.body.setAttribute("data-gallery-ready", "true"));
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      agentsMonitor.stop();
    };
  }, []);
  return <>{children}</>;
}

function Gallery() {
  return (
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <VoiceSettingsProvider>
            <SiteSettingsProvider>
              <OperatorIdentityProvider>
                <SiteAssistProvider>
                  <MemoryRouter initialEntries={[ROUTES[page]]}>
                    <PresentationProvider>
                      <ProjectProvider>
                        <PageSubtitleProvider>
                          <SessionProvider>
                            <VoiceSessionProvider>
                              <Toaster />
                              <TrashActionProvider>
                                <SiteAssistRouteSync />
                                <HeaderSearchProvider>
                                  <AdminSidebarProvider>
                                    <Ready>
                                      <Routes>
                                        <Route element={<Layout />}>
                                          <Route path="/" element={<ChatStandIn fresh />} />
                                          <Route path="/chat/*" element={<ChatStandIn fresh={false} />} />
                                          <Route path="/dashboard" element={<HomeStandIn />} />
                                          <Route path="/admin/accounts" element={<AccountsStandIn />} />
                                          <Route path="/inbox" element={<Inbox />} />
                                          <Route path="/inbox/:segment" element={<Inbox />} />
                                          <Route path="*" element={<HomeStandIn />} />
                                        </Route>
                                      </Routes>
                                    </Ready>
                                  </AdminSidebarProvider>
                                </HeaderSearchProvider>
                                <SiteAssistButton />
                                <DeferredSiteAssistPanel />
                              </TrashActionProvider>
                            </VoiceSessionProvider>
                          </SessionProvider>
                        </PageSubtitleProvider>
                      </ProjectProvider>
                    </PresentationProvider>
                  </MemoryRouter>
                </SiteAssistProvider>
              </OperatorIdentityProvider>
            </SiteSettingsProvider>
          </VoiceSettingsProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);

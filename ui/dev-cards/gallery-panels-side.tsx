/**
 * The tabs-on-either-side gallery (Frank, 2026-11-18: "put the preview tabs on the left ... so you can flip sides"):
 * the app's real `Layout` (the sidebar's icon at the top left, the status corner at the top right, the page column)
 * around a chat page that lays its split out as `ChatArtifactWorkspace` does for the person's setting
 * (`lib/panels-side.ts`): the real `ResizablePanelGroup`, the real divider, the real `PanelHost` band over a few url
 * tabs, and the real narrow `Thread` with its controls band, in the order the side gives. The chat's runtime is not
 * here (the real workspace needs the whole chat runtime), so the order itself is pinned by
 * `ui/src/test/chat-panels-collapse.test.tsx`, which renders the real workspace; this page is for the paint: the
 * corner, the sidebar's icon, the band, the divider and the narrow chat's controls, on each side. Nothing here ships;
 * it sits outside the app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-panels-side.html`;
 * `gallery-panels-side.shoot.mjs` shoots it.
 *
 * Query parameters: `side=left|right` (default right), `tabs=1..4` (default 3), `theme=dark`; `wait=1`: a reload of a chat
 * this browser last saw with its tabs open, where the chat is drawn only once the shooter calls `__drawChat()`, as the
 * app draws it only after the agent list.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PanelResizeHandle } from "react-resizable-panels";
import "../src/index.css";
import Layout from "../src/components/Layout";
import Thread from "../src/components/assistant-ui/thread";
import { ChatHeaderControls } from "../src/components/assistant-ui/thread/ChatHeaderControls";
import PanelHost from "../src/components/panels/PanelHost";
import { CHAT_SPLIT, readPanelsSplit } from "../src/components/panels/panels-split";
import type { PanelsApi } from "../src/components/panels/usePanels";
import type { PanelTab } from "../src/components/panels/types";
import { ResizablePanel, ResizablePanelGroup } from "../src/components/ui/resizable";
import { Toaster } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { GatewayContext } from "../src/gateway/store";
import { agentsMonitor } from "../src/monitors/instances";
import { writeTabsSeen } from "../src/lib/chat-panels-memory";
import { chatPathForSessionKey } from "../src/lib/chat-routes";
import { cn } from "../src/lib/utils";
import { setPanelsOpen } from "../src/lib/panels-open-store";
import { setPanelsToggle } from "../src/lib/panels-toggle-store";
import { showPanelsSide } from "../src/lib/panels-side";
import { usePanelsSideValue } from "../src/hooks/usePanelsSideValue";
import { useSidebarCollapse } from "../src/contexts/SidebarCollapseContext";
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
import { SiteAssistProvider, SiteAssistRouteSync } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";
import { GALLERY_SESSION_KEY, GalleryChat, createGalleryThreads } from "./gallery-shell-thread";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");
// The person's setting, as the app has it in this browser before its first paint.
showPanelsSide(params.get("side") === "left" ? "left" : "right");
const count = Math.max(1, Math.min(4, Number(params.get("tabs") ?? "3") || 3));
// For the shooter: the person's change of side, made live while the chat is open (what the setting, another browser or an
// agent does), so the split's own handling of a flip is measured and not only a load on either side.
(window as unknown as { __setPanelsSide: typeof showPanelsSide }).__setPanelsSide = showPanelsSide;

const waits = params.get("wait") === "1";
writeTabsSeen(GALLERY_SESSION_KEY, waits);

const gateway = createShellGateway();
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const THREADS = createGalleryThreads();
const noop = () => {};
const TITLES = ["Q3 report", "Landing page", "Sales.xlsx", "Supplier portal"];

function tabsFor(n: number): PanelTab[] {
  return TITLES.slice(0, n).map((title, i) => ({
    id: `t${i + 1}`,
    kind: "url",
    title,
    source: { url: `/dev-cards/button-frames.html?tab=${i + 1}&theme=${theme}` },
    openedBy: "agent",
    openedAt: i,
  }));
}

/** Says in the console when the part it stands in mounts and unmounts, so a flip's remounts can be read (the shooter does). */
function MountProbe({ name }: { name: string }) {
  useEffect(() => {
    console.info(`gallery: ${name} mounted`);
    return () => console.info(`gallery: ${name} unmounted`);
  }, [name]);
  return null;
}

/** The split as ChatArtifactWorkspace lays it out: the tabs first on the left, the chat first on the right. */
function Split() {
  const side = usePanelsSideValue();
  useEffect(() => {
    console.info("gallery: split mounted");
    return () => console.info("gallery: split unmounted");
  }, []);
  const { requestHide, setPreviewActive } = useSidebarCollapse();
  const [tabs, setTabs] = useState(() => tabsFor(count));
  const [activeTabId, setActive] = useState<string | null>(tabs[0]?.id ?? null);
  const panels = useMemo<PanelsApi>(
    () => ({
      state: { tabs, activeTabId, rev: 1 },
      loaded: true,
      activeTab: tabs.find((t) => t.id === activeTabId) ?? null,
      open: async () => ({ ok: true }),
      focus: (id) => setActive(id),
      close: (id) => {
        const next = tabs.filter((t) => t.id !== id);
        setTabs(next);
        if (activeTabId === id) setActive(next[0]?.id ?? null);
      },
      saveView: () => undefined,
      fileSaved: () => undefined,
    }),
    [tabs, activeTabId],
  );
  // What the workspace tells the shell while tabs are open: the sidebar hides, and the corner shrinks to the bell and
  // the tabs' toggle.
  useEffect(() => {
    setPreviewActive(true);
    requestHide();
    setPanelsOpen(true);
    setPanelsToggle({ mode: "hide", count: tabs.length, attention: null, onToggle: noop });
    return () => {
      setPanelsOpen(false);
      setPanelsToggle(null);
    };
  }, [requestHide, setPreviewActive, side, tabs.length]);

  const tabsHandle = (
    <div className="relative flex w-px">
      <PanelResizeHandle
        aria-label="Resize the chat and the tabs"
        className={cn(
          "flex w-px bg-border",
          "after:absolute after:inset-y-0 after:left-1/2 after:w-1 after:-translate-x-1/2",
          "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        )}
      />
    </div>
  );
  const tabsPanel = (
    <ResizablePanel
      id="tabs"
      order={side === "left" ? 1 : 2}
      defaultSize={readPanelsSplit(CHAT_SPLIT)}
      minSize={35}
      className="min-w-0 overflow-hidden"
    >
      <div className="h-full">
        <MountProbe name="tabs" />
        <PanelHost panels={panels} side={side} sessionKey={GALLERY_SESSION_KEY} />
      </div>
    </ResizablePanel>
  );
  return (
    <ChatModelProvider agentId="main">
      <GalleryChat messages={THREADS.long}>
        <div className="relative h-full min-h-0 min-w-0 overflow-hidden">
          <ResizablePanelGroup direction="horizontal" className="min-w-0">
            {side === "left" ? <>{tabsPanel}{tabsHandle}</> : null}
            {/* The workspace gives the chat 60 and then sets the tabs' share exactly; here the chat is what is left of it. */}
            <ResizablePanel id="chat" order={side === "left" ? 2 : 1} defaultSize={100 - readPanelsSplit(CHAT_SPLIT)} minSize={15} className="min-w-0">
              <div className="flex h-full min-h-0 flex-col">
                <MountProbe name="chat" />
                <Thread
                  squeezed
                  tabsSide={side}
                  topLeft={<ChatHeaderControls sessionKey={GALLERY_SESSION_KEY} onOpenPreview={noop} />}
                  placeholder="Write to Mai..."
                  agentName="main"
                  onForkAtMessage={noop}
                  onDeleteMessage={noop}
                  onRewindToMessage={noop}
                />
              </div>
            </ResizablePanel>
            {side === "right" ? <>{tabsHandle}{tabsPanel}</> : null}
          </ResizablePanelGroup>
        </div>
      </GalleryChat>
    </ChatModelProvider>
  );
}

/** The chat page: with `wait=1` empty until the shooter draws the chat. */
function ChatPage() {
  const [drawn, setDrawn] = useState(!waits);
  useEffect(() => {
    (window as unknown as { __drawChat: () => void }).__drawChat = () => setDrawn(true);
  }, []);
  return drawn ? <Split /> : null;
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
                  <MemoryRouter initialEntries={[chatPathForSessionKey(GALLERY_SESSION_KEY)]}>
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
                                          <Route path="/chat/*" element={<ChatPage />} />
                                          <Route path="*" element={<ChatPage />} />
                                        </Route>
                                      </Routes>
                                    </Ready>
                                  </AdminSidebarProvider>
                                </HeaderSearchProvider>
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

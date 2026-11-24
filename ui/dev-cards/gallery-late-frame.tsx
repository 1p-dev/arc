/**
 * A mid-turn message that lands just after a reply's text, as the chat draws it (T-50c00f0f7f3d): the real
 * `AgentRuntimeProvider` around the real `Thread` and composer, over gallery-late-frame-runtime.ts, which sends the
 * events in mai's order. Nothing here ships; `vite` serves it from `ui/` at `/dev-cards/gallery-late-frame.html`, and
 * `e2e/late-frame-duplicate.spec.ts` drives it. Query: `theme=dark`; `lateMs`, how long after the drain's pushes the
 * held text frame arrives (80 by default; the coalescer's window is 150); `order=flushed`, the held frame goes out
 * before the pushes (the gateway's order since #194); `hosted=1`, a chat another instance started, whose messages go
 * through the session-input door untagged as steers; `teamchat=hide`, team-chat rows fold into the chat's marker.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import { AgentRuntimeProvider } from "../src/components/assistant-ui/AgentRuntimeProvider";
import Thread from "../src/components/assistant-ui/thread";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { Toaster } from "../src/components/ui/sonner";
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
import { SidebarCollapseProvider, SIDEBAR_HIDDEN_STORAGE_KEY } from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";
import { installLateFrameRuntime } from "./gallery-late-frame-runtime";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");
const number = (name: string, fallback: number) => {
  const value = Number(params.get(name));
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

try {
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
} catch {
  /* a blocked store: the sidebar starts pinned, which only moves the page */
}

const SESSION_KEY = params.get("hosted") === "1" ? "agent:main:a2a:0123456789abcdef" : "agent:main:chat-2";
const gateway = createShellGateway();
installLateFrameRuntime(gateway, SESSION_KEY, {
  lateMs: number("lateMs", 80),
  order: params.get("order") === "flushed" ? "flushed" : "held",
  teamChatDisplay: params.get("teamchat") === "hide" ? "hide" : undefined,
});
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Shell() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <div className="flex flex-col bg-background text-foreground overflow-clip" style={{ height: "100dvh" }}>
      <main data-sidebar-page-surface className="relative min-h-0 min-w-0 flex-1 overflow-hidden outline-none">
        <div className="page-backdrop flex h-full w-full flex-col bg-background">
          <VoiceSettingsProvider>
            <ChatModelProvider agentId="main">
              <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY}>
                <div className="relative h-full min-h-0 min-w-0 w-full overflow-hidden">
                  <div className="flex h-full min-h-0 flex-col">
                    <Thread agentName="main" placeholder="Write to Mai..." />
                  </div>
                </div>
              </AgentRuntimeProvider>
            </ChatModelProvider>
          </VoiceSettingsProvider>
        </div>
      </main>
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
            <MemoryRouter initialEntries={[`/chat/${encodeURIComponent(SESSION_KEY)}`]}>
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

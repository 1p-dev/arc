/**
 * A long chat whose latest rows mostly draw nothing, as the chat opens it (the operator's ARC Local chat, 16 Dec 2026): the
 * real `AgentRuntimeProvider` around the real `Thread` and composer, over gallery-long-chat-end-runtime.ts. The
 * opening window of 50 rows holds one reply among system rows that draw no card, so it does not fill the view; the
 * older rows come in after the reveal. The chat must open at its end, the reply just above the composer. Nothing
 * here ships; `vite` serves it from `ui/` at `/dev-cards/gallery-long-chat-end.html`, and
 * `gallery-long-chat-end.shoot.mjs` shoots it. Query: `theme=dark`.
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
import { installLongChatRuntime } from "./gallery-long-chat-end-runtime";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");

try {
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
} catch {
  /* a blocked store: the sidebar starts pinned, which only moves the page */
}

const SESSION_KEY = "agent:main:chat-long";
const gateway = createShellGateway();
installLongChatRuntime(gateway, SESSION_KEY);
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

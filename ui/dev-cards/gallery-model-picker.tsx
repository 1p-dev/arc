/**
 * The model picker gallery: the real chat composer, whose model picker opens as the big modal with its sticky Use bar,
 * over the shell gallery's fake gateway and a small catalogue (gallery-model-picker-runtime.ts). Served by `vite` from
 * `ui/` at `/dev-cards/gallery-model-picker.html`; `gallery-model-picker.shoot.mjs` shoots it. `?theme=dark` for dark.
 * Nothing here ships; it sits outside the app's entry graph.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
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
import { ChatModelProvider, useChatModel } from "../src/contexts/ChatModelContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { SidebarCollapseProvider, SIDEBAR_HIDDEN_STORAGE_KEY } from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { chatPathForSessionKey } from "../src/lib/chat-routes";
import { createShellGateway } from "./gallery-shell-gateway";
import { PINNED_CHOSEN_BY, installModelsRuntime } from "./gallery-model-picker-runtime";
import { GalleryChat, createGalleryThreads } from "./gallery-shell-thread";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");

// The sidebar is hidden, so the chat's controls stand where they do when it is.
try {
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
} catch {
  /* a blocked store: the sidebar starts pinned, which only moves the bar */
}

const SESSION_KEY = "agent:main:chat-2";
const gateway = createShellGateway();
installModelsRuntime(gateway);
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const THREADS = createGalleryThreads();
const noop = () => {};
const entry = chatPathForSessionKey(SESSION_KEY);

// `?chosen=you|agent|auto|plan|fallback` pins the chat as the server would and restores the chat's own record of what chose
// the model, the way AgentRuntimeProvider does from chat.activity; `?chosen=rule|agent-models|default-order` comes
// from routing.test (gallery-model-picker-runtime.ts).
const CHOSEN = params.get("chosen") ?? "";
const PIN = "openai-codex/gpt-6-sol";

function GalleryChoice() {
  const { restoreModel, restoreChatChoice } = useChatModel();
  useEffect(() => {
    const record = PINNED_CHOSEN_BY[CHOSEN];
    if (!record) return;
    restoreModel(PIN);
    restoreChatChoice({ sessionKey: SESSION_KEY, pin: PIN, chosenBy: record as never });
  }, [restoreModel, restoreChatChoice]);
  return null;
}

function ChatPage() {
  return (
    <VoiceSettingsProvider>
      <ChatModelProvider agentId="main">
        <GalleryChoice />
        <GalleryChat messages={THREADS.long}>
          <div className="relative h-full min-h-0 min-w-0 w-full overflow-hidden">
            <div className="flex h-full min-h-0 flex-col">
              <Thread
                placeholder="Write to Mai..."
                agentName="main"
                onForkAtMessage={noop}
                onDeleteMessage={noop}
                onRewindToMessage={noop}
              />
            </div>
          </div>
        </GalleryChat>
      </ChatModelProvider>
    </VoiceSettingsProvider>
  );
}

function Shell() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <div className="flex flex-col bg-background text-foreground overflow-clip" style={{ height: "100dvh" }}>
      <main data-sidebar-page-surface className="relative min-h-0 min-w-0 flex-1 overflow-hidden outline-none">
        <div className="page-backdrop flex h-full w-full flex-col bg-background">
          <ChatPage />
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
            <MemoryRouter initialEntries={[entry]}>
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

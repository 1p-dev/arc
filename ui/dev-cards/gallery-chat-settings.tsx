/**
 * The chat settings gallery (private-repo/1p/plans/session-compaction-strategies/, tasks 5.5 to 5.7): the real chat page's
 * `Thread` with the real `ChatHeaderControls` in its top-left slot (information and the actions menu; Share and the
 * gear in the strip beside the input) and the real "Chat settings" modal with its areas, sections and pages, over the shell gallery's fake
 * gateway and the stand-ins for the compaction runtime (gallery-chat-settings-runtime.ts) and the pins
 * (gallery-chat-settings-pins.ts). Nothing here ships; it sits outside the app's entry
 * graph and is served by `vite` from `ui/` at `/dev-cards/gallery-chat-settings.html`. `gallery-chat-settings.shoot.mjs`
 * shoots it.
 *
 * Query parameters:
 * - `theme=dark`.
 * - `scenario=default|clamped|idle|unknown|empty|turn|fresh|limited|native`: what the runtime answers (see the runtime stand-in).
 * - `readonly=1`: the chat is a transcript nobody can write in.
 * - `settings=<section>` or `<section>/<page>` (`compaction`, `compaction/history`, `pinned`, `pinned/add`, and the
 *   old `pinned-items`): opens the modal on that page, as a link to the chat's address does.
 * - `pins=default|empty|sandbox|harness|heavy`: what the chat has pinned (see the pins stand-in).
 * - `text=small|large`: the chat's text size, as stored on the instance (see the ui.prefs stand-in).
 * - `arc=main|given`: the chat is an arc's main chat, its go-ahead not given or given (see the arc stand-in).
 * - `help=1|empty`: the real Help panel (`SiteAssistPanel`) open beside the chat, on a conversation of one exchange or
 *   none yet (see the Help stand-in), so the chat's text size can be read in it too.
 *
 * All chats › Security reads the permission levels from gallery-chat-settings-permissions.ts: five agents, the chat's
 * (Mai) on the site default. All chats › Voice reads Mai's voice from gallery-chat-settings-voice.ts.
 * `gallery-chat-settings-security.shoot.mjs` shoots both pages and the default's confirmations.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import Thread from "../src/components/assistant-ui/thread";
import { ChatHeaderControls } from "../src/components/assistant-ui/thread/ChatHeaderControls";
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
import { SiteAssistProvider, useSiteAssist } from "../src/site-assist/SiteAssistContext";
import SiteAssistPanel from "../src/site-assist/SiteAssistPanel";
import { chatPathForSessionKey } from "../src/lib/chat-routes";
import { createShellGateway } from "./gallery-shell-gateway";
import { GalleryChat, createGalleryThreads } from "./gallery-shell-thread";
import { installCompactionRuntime, type Scenario } from "./gallery-chat-settings-runtime";
import { installPinsRuntime, type PinsScenario } from "./gallery-chat-settings-pins";
import { installUiPrefs } from "./gallery-chat-settings-prefs";
import { installArcMainChat } from "./gallery-chat-settings-arc";
import { installPermissionsRuntime } from "./gallery-chat-settings-permissions";
import { installVoiceRuntime } from "./gallery-chat-settings-voice";
import { installHelpChat } from "./gallery-chat-settings-help";
import { ChatTextSizeSync } from "../src/components/ChatTextSizeSync";
import { applyChatTextSizeMirror } from "../src/lib/chat-text-size";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const requested = params.get("scenario");
const scenario: Scenario = (["default", "clamped", "idle", "unknown", "empty", "turn", "fresh", "limited", "native"] as const).find((name) => name === requested) ?? "default";
const readOnly = params.get("readonly") === "1";
const settings = params.get("settings");
document.documentElement.classList.toggle("dark", theme === "dark");

// The sidebar is hidden, so the chat's controls stand where they do when it is: right of the one sidebar icon's place.
try {
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
} catch {
  /* a blocked store: the sidebar starts pinned, which only moves the bar */
}

const SESSION_KEY = "agent:main:chat-2";
const gateway = createShellGateway();
installCompactionRuntime(gateway, SESSION_KEY, scenario);
const pins = (["default", "empty", "sandbox", "harness", "heavy"] as const).find((name) => name === params.get("pins"));
installPinsRuntime(gateway, SESSION_KEY, pins ?? ("default" satisfies PinsScenario));
installUiPrefs(gateway, params.get("text"));
installPermissionsRuntime(gateway);
installVoiceRuntime(gateway);
const arc = params.get("arc");
if (arc === "main" || arc === "given" || arc === "old" || arc === "division") {
  installArcMainChat(gateway, SESSION_KEY, arc);
}
const help = params.get("help") === "empty" ? "empty" : params.get("help") === "1" ? "chat" : null;
if (help) installHelpChat(gateway, help);
// As main.tsx does: the first paint at the size this browser last saw.
applyChatTextSizeMirror();
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const THREADS = createGalleryThreads();
const noop = () => {};
const entry = `${chatPathForSessionKey(SESSION_KEY)}${settings === null ? "" : `?settings=${encodeURIComponent(settings)}`}`;

function ChatPage() {
  const controls = useMemo(() => <ChatHeaderControls sessionKey={SESSION_KEY} readOnly={readOnly} onOpenPreview={noop} />, []);
  return (
    <VoiceSettingsProvider>
      <ChatModelProvider agentId="main">
        <GalleryChat messages={THREADS.long}>
          <div className="relative h-full min-h-0 min-w-0 w-full overflow-hidden">
            <div className="flex h-full min-h-0 flex-col">
              <Thread
                topLeft={controls}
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

/** `?help=`: the Help panel opened from its button, as on a page beside which it is not already open. */
function HelpPanel() {
  const { open } = useSiteAssist();
  useEffect(() => open(), [open]);
  return (
    <VoiceSettingsProvider>
      <SiteAssistPanel />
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
      {help ? <HelpPanel /> : null}
      <Toaster />
      <ChatTextSizeSync />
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

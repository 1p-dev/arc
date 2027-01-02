/**
 * The model picker gallery: the real chat composer, whose model picker opens as the big modal with its sticky Use bar,
 * over the shell gallery's fake gateway and a small catalogue (gallery-model-picker-runtime.ts). Served by `vite` from
 * `ui/` at `/dev-cards/gallery-model-picker.html`; `gallery-model-picker.shoot.mjs` shoots it. `?theme=dark` for dark.
 * `?modal=1` opens the full-screen picker (the one routing, cron and harness settings use) over the chat instead.
 * Nothing here ships; it sits outside the app's entry graph.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useCallback, useEffect, useState } from "react";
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
import {
  ChatModelProvider,
  useChatModel,
  useChatModelChatStartedRef,
  useChatModelSessionKeyRef,
  useChatModelSessionSettingsQueueRef,
  type SessionOverridesDraft,
} from "../src/contexts/ChatModelContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { SidebarCollapseProvider, SIDEBAR_HIDDEN_STORAGE_KEY } from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { chatPathForSessionKey } from "../src/lib/chat-routes";
import { ModelPickerModal } from "../src/components/ModelPickerModal";
import { useConnectedModels } from "../src/monitors/hooks";
import { createShellGateway } from "./gallery-shell-gateway";
import { SystemNoticeCard } from "../src/components/assistant-ui/thread/cards";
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
const PIN_PARAM = params.get("pin");
const PIN = PIN_PARAM || "openai-codex/gpt-6-sol";
const LIVE = params.get("live") === "1";
const HONEST = params.get("honest") === "1";
const TEMP_FALLBACK = params.get("tempfallback") === "1";
const REPIN = params.get("repin") === "1";
const MODAL = params.get("modal") === "1";
// `?call=1` gives the composer its call button (the runtime answers that voice is on).
const CALL = params.get("call") === "1";
// `?agent=1` reserves the agent picture's room left of the model button (34px plus the row's 2px gap = 36px,
// matching the room a real chat leaves).
const AGENT = params.get("agent") === "1";
// `?fellback=1`: the chat was picked as Player One Provider's Claude Sonnet 5.5, moved to the Anthropic plan, and every
// plan account is out, so the turn fell through to Player One Provider (T-01ba3cb8b672): the chip, the picker's
// fallback line and the transcript's Arc Routing card as the runtime sends them.
const FELL_BACK = params.get("fellback") === "1";
const FELL_BACK_PLAN = "anthropic/claude-sonnet-5-5";
const FELL_BACK_PICKED = "player-one-provider/claude-sonnet-5-5";
// `?peruse=1`: the same chat left on Player One Provider (its plan resting when the move was asked), no fallback:
// the chip's Pay per use note (T-01ba3cb8b672 review P2-2).
const PER_USE = params.get("peruse") === "1";

/** The full-screen picker on the shared connected-models store, as its callers open it. */
function GalleryFullPicker() {
  const { models, providers } = useConnectedModels();
  if (models.length === 0) return null;
  return <ModelPickerModal models={models} connectedProviders={providers} onSelect={noop} onClose={noop} />;
}

function GalleryChoice({ onRecord }: { onRecord: (patch: SessionOverridesDraft) => void }) {
  const {
    restoreModel,
    restoreChatChoice,
    restoreSettings,
    restoreFallback,
    restoreTemporaryFallback,
    restoreRepinNotice,
  } = useChatModel();
  const startedRef = useChatModelChatStartedRef();
  const sessionKeyRef = useChatModelSessionKeyRef();
  const queueRef = useChatModelSessionSettingsQueueRef();
  useEffect(() => {
    if (LIVE) {
      startedRef.current = true;
      sessionKeyRef.current = SESSION_KEY;
      queueRef.current = (patch) => {
        onRecord({ ...patch });
        return true;
      };
      restoreSettings({ thinkingLevel: "high", thinkingLevelIsOverride: false, thinkingLevelSource: "model-default" });
    }
    if (HONEST && TEMP_FALLBACK) {
      restoreModel("anthropic/claude-opus-5-5");
      restoreTemporaryFallback?.({
        active: true,
        pinnedModel: "anthropic/claude-opus-5-5",
        fallbackModel: "anthropic/claude-sonnet-5",
        reason: "All Opus accounts cooling",
        retryAt: new Date("2026-12-04T03:30:00Z").getTime(),
      });
    }
    if (HONEST && REPIN) {
      restoreRepinNotice?.({
        oldModel: "anthropic/claude-legacy-off",
        newModel: "anthropic/claude-opus-5-5",
        reason: "Switched off for chat",
        at: 1764813600000,
      });
    }
    if (PER_USE) {
      // `&pin=<provider/model>` picks another of the per-use rows (the long name of the phone button's spec).
      const picked = PIN_PARAM || FELL_BACK_PICKED;
      restoreModel(picked);
      restoreChatChoice({ sessionKey: SESSION_KEY, pin: picked, chosenBy: { by: "you" } as never });
      return;
    }
    if (FELL_BACK) {
      restoreModel(FELL_BACK_PLAN);
      restoreChatChoice({ sessionKey: SESSION_KEY, pin: FELL_BACK_PLAN, chosenBy: { by: "plan", from: FELL_BACK_PICKED } as never });
      restoreFallback({ selected: FELL_BACK_PLAN, active: FELL_BACK_PICKED, reason: "rate limit" });
      return;
    }
    const record = PINNED_CHOSEN_BY[CHOSEN] ?? (PIN_PARAM ? { by: "you" } : null);
    if (!record) return;
    restoreModel(PIN);
    restoreChatChoice({ sessionKey: SESSION_KEY, pin: PIN, chosenBy: record as never });
  }, [
    onRecord,
    queueRef,
    restoreChatChoice,
    restoreFallback,
    restoreModel,
    restoreRepinNotice,
    restoreSettings,
    restoreTemporaryFallback,
    sessionKeyRef,
    startedRef,
  ]);
  return null;
}

function ChatPage() {
  const [records, setRecords] = useState<SessionOverridesDraft[]>([]);
  const handleRecord = useCallback((patch: SessionOverridesDraft) => {
    setRecords((prev) => {
      const next = [...prev, patch];
      (window as unknown as { __galleryChatRecords?: SessionOverridesDraft[] }).__galleryChatRecords = next;
      return next;
    });
  }, []);
  useEffect(() => {
    (window as unknown as { __galleryChatRecords?: SessionOverridesDraft[] }).__galleryChatRecords = [];
  }, []);
  return (
    <VoiceSettingsProvider>
      <ChatModelProvider agentId="main">
        <GalleryChoice onRecord={handleRecord} />
        <GalleryChat messages={THREADS.long}>
          <div className="relative h-full min-h-0 min-w-0 w-full overflow-hidden">
            <div className="flex h-full min-h-0 flex-col">
              {LIVE && records.length > 0 && (
                <div
                  data-gallery-chat-records
                  className="mx-auto mt-2 flex w-full max-w-3xl flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 text-xs text-muted-foreground"
                >
                  <span className="font-medium text-foreground">Chat settings recorded ({records.length}):</span>
                  {records.map((entry, idx) => (
                    <span key={idx} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                      {JSON.stringify(entry)}
                    </span>
                  ))}
                </div>
              )}
              {FELL_BACK && (
                <div data-gallery-fellback-card className="mx-auto mt-2 w-full max-w-3xl">
                  <SystemNoticeCard
                    system={{
                      type: "model-fallback",
                      severity: "warn",
                      data: {
                        fromProvider: "anthropic",
                        fromModel: "claude-sonnet-5-5",
                        toProvider: "player-one-provider",
                        toModel: "claude-sonnet-5-5",
                        reason: "rate limit",
                      },
                    }}
                    text={`Model fell back from ${FELL_BACK_PLAN} to ${FELL_BACK_PICKED} (rate limit).`}
                  />
                </div>
              )}
              <Thread
                placeholder="Write to Mai..."
                agentName="main"
                composerExtra={AGENT ? <div aria-hidden className="h-[36px] w-[34px] shrink-0" /> : undefined}
                onVoiceCall={CALL ? noop : undefined}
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
      {MODAL && <GalleryFullPicker />}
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

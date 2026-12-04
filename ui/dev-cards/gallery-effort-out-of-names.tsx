/**
 * Real-data visual verification gallery for `arc/effort-out-of-model-names`,
 * built from a sample `google-antigravity` + `cliproxy` model list:
 * - `?theme=light|dark` — chat composer + chat-input trigger pinned to one ref (`google-antigravity/gemini-4-neon-xhigh` at `xhigh`, or
 *   `?pin=cliproxy/gemini-4-neon-xhigh`).
 * - Clicking the trigger opens the real ModelEffortPicker modal showing folded
 *   Antigravity & CLIProxyAPI rows with zero effort words in model names and
 *   full combined effort ladders (`Low / Medium / High / Extra`).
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
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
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
import { createShellGateway } from "./gallery-shell-gateway";
import { GalleryChat, createGalleryThreads } from "./gallery-shell-thread";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");

try {
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
} catch {
  /* ignore storage errors */
}

const SESSION_KEY = "agent:main:chat-2";
const PIN = params.get("pin") ?? "google-antigravity/gemini-4-neon-xhigh";
const INITIAL_EFFORT = params.get("effort") ?? "xhigh";

/** Sample `google-antigravity` + `cliproxy` folded rows. */
const FOLDED_MODELS = [
  {
    provider: "google-antigravity",
    id: "gemini-4-neon-xhigh",
    name: "Gemini 4 Neon",
    canonicalRef: "google/gemini-4-neon",
    connected: true,
    routed: true,
    billing: "in_your_plan",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    reasoning: true,
    releasedAt: "2026-11-18",
    tagline: "Google's strongest reasoning model on Antigravity.",
    capabilities: { agentic: "native", coding: "native", vision: "native" },
    effort: {
      levels: ["low", "medium", "high", "xhigh"],
      native: "high",
      default: "high",
      note: "Supports low through extra-high reasoning on Antigravity; cannot be switched off.",
    },
    effortVariants: {
      low: "gemini-4-neon-low",
      medium: "gemini-4-neon-medium",
      high: "gemini-4-neon-high",
      xhigh: "gemini-4-neon-xhigh",
    },
    foldedIds: ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh"],
  },
  {
    provider: "google-antigravity",
    id: "gemini-4-hydrogen-xhigh",
    name: "Gemini 4 Hydrogen",
    canonicalRef: "google/gemini-4-hydrogen",
    connected: true,
    routed: true,
    billing: "in_your_plan",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    reasoning: true,
    releasedAt: "2026-11-14",
    tagline: "Balanced Gemini 4 flagship served on Antigravity.",
    capabilities: { agentic: "native", coding: "native", vision: "native" },
    effort: {
      levels: ["low", "medium", "high", "xhigh"],
      native: "high",
      default: "high",
    },
    effortVariants: {
      low: "gemini-4-hydrogen-low",
      medium: "gemini-4-hydrogen-medium",
      high: "gemini-4-hydrogen-high",
      xhigh: "gemini-4-hydrogen-xhigh",
    },
    foldedIds: [
      "gemini-4-hydrogen-low",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-xhigh",
    ],
  },
  {
    provider: "google-antigravity",
    id: "gemini-4-hydrogen-tiered-xhigh",
    name: "Gemini 4 Hydrogen (Tiered)",
    canonicalRef: "google/gemini-4-hydrogen",
    connected: true,
    routed: true,
    billing: "in_your_plan",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    reasoning: true,
    releasedAt: "2026-11-14",
    tagline: "Tiered Antigravity channel variant.",
    capabilities: { agentic: "native", coding: "native" },
    effort: {
      levels: ["low", "medium", "high", "xhigh"],
      native: "high",
      default: "high",
    },
    effortVariants: {
      low: "gemini-4-hydrogen-tiered-high",
      medium: "gemini-4-hydrogen-tiered-high",
      high: "gemini-4-hydrogen-tiered-high",
      xhigh: "gemini-4-hydrogen-tiered-xhigh",
    },
    foldedIds: ["gemini-4-hydrogen-tiered-high", "gemini-4-hydrogen-tiered-xhigh"],
  },
  {
    provider: "google-antigravity",
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    canonicalRef: "google/gemini-4-carbon",
    connected: true,
    routed: true,
    billing: "in_your_plan",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    reasoning: true,
    releasedAt: "2026-11-10",
    capabilities: { agentic: "native", coding: "native" },
    effort: { levels: ["low", "medium", "high"], native: "medium", default: "medium" },
    effortVariants: {
      low: "gemini-4-carbon",
      medium: "gemini-4-carbon",
      high: "gemini-4-carbon",
    },
    foldedIds: ["gemini-4-carbon", "gemini-4-carbon-medium", "gemini-4-carbon-low"],
  },
  {
    provider: "google-antigravity",
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    canonicalRef: "anthropic/claude-opus-5-5",
    connected: true,
    routed: true,
    billing: "in_your_plan",
    contextWindow: 200_000,
    maxTokens: 32_768,
    reasoning: true,
    releasedAt: "2026-11-12",
    tagline: "Claude Opus 5.5 served through Antigravity.",
    capabilities: { agentic: "native", coding: "native", vision: "native" },
    effort: { levels: ["low", "medium", "high"], native: "high", default: "high" },
    effortVariants: {
      low: "claude-opus-5-5",
      medium: "claude-opus-5-5",
      high: "claude-opus-5-5",
    },
    foldedIds: ["claude-opus-5-5", "claude-opus-5-5-medium", "claude-opus-5-5-low"],
  },
  {
    provider: "google-antigravity",
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    canonicalRef: "anthropic/claude-sonnet-5-5",
    connected: true,
    routed: true,
    billing: "in_your_plan",
    contextWindow: 200_000,
    maxTokens: 32_768,
    reasoning: true,
    releasedAt: "2026-11-12",
    capabilities: { agentic: "native", coding: "native", vision: "native" },
    effort: { levels: ["low", "medium", "high"], native: "high", default: "high" },
    effortVariants: {
      low: "claude-sonnet-5-5",
      medium: "claude-sonnet-5-5",
      high: "claude-sonnet-5-5",
    },
    foldedIds: ["claude-sonnet-5-5", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-low"],
  },
  {
    provider: "google-antigravity",
    id: "gemini-3.8-flash-tiered",
    name: "Gemini 3.8 Flash (Tiered)",
    canonicalRef: "google/gemini-3.8-flash",
    connected: true,
    routed: true,
    billing: "in_your_plan",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    reasoning: true,
    releasedAt: "2026-10-20",
    capabilities: { agentic: "native", fast: "native" },
    effort: { levels: ["low", "medium", "high"], native: "medium", default: "medium" },
  },
  {
    provider: "cliproxy",
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    canonicalRef: "anthropic/claude-opus-5-5",
    connected: true,
    routed: true,
    billing: "in_your_plan",
    upstreams: ["claude-code"],
    contextWindow: 200_000,
    maxTokens: 32_768,
    reasoning: true,
    releasedAt: "2026-11-12",
    capabilities: { agentic: "native", coding: "native", vision: "native" },
    effort: {
      levels: ["low", "medium", "high", "xhigh", "max", "adaptive"],
      native: "adaptive",
      default: "high",
      adaptive: true,
    },
  },
  {
    provider: "cliproxy",
    id: "gemini-4-neon-xhigh",
    name: "Gemini 4 Neon",
    canonicalRef: "google/gemini-4-neon",
    connected: true,
    routed: true,
    billing: "in_your_plan",
    upstreams: ["antigravity"],
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    reasoning: true,
    releasedAt: "2026-11-18",
    capabilities: { agentic: "native", coding: "native", vision: "native" },
    effort: { levels: ["low", "medium", "high", "xhigh"], native: "high", default: "high" },
    effortVariants: {
      low: "gemini-4-neon-low",
      medium: "gemini-4-neon-medium",
      high: "gemini-4-neon-high",
      xhigh: "gemini-4-neon-xhigh",
    },
    foldedIds: ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh"],
  },
];

const ROUTERS = [
  {
    provider: "cliproxy",
    upstreams: [
      { id: "claude-code", company: "anthropic", kind: "subscription", label: "Claude Code", accountCount: 2 },
      { id: "antigravity", company: "google", kind: "subscription", label: "Antigravity", accountCount: 2 },
    ],
  },
];

const PROVIDERS = [
  {
    provider: "google-antigravity",
    source: "profile",
    type: "oauth",
    billing: "in_your_plan",
    catalogueAccount: { plan: "always" },
  },
  {
    provider: "cliproxy",
    source: "profile",
    type: "oauth",
    billing: "in_your_plan",
    catalogueAccount: { plan: "always" },
  },
];

function ok(payload: unknown): Promise<ResponseFrame> {
  return Promise.resolve({ type: "res", id: "gallery", ok: true, payload });
}

const patchListeners = new Set<(patch: SessionOverridesDraft) => void>();

function installRuntime(gw: GatewayClient) {
  const baseRequest = gw.request.bind(gw);
  gw.request = ((method: string, reqParams?: unknown) => {
    if (method === "sessions.patch") {
      const p = (reqParams ?? {}) as SessionOverridesDraft & { key?: string };
      const recorded: SessionOverridesDraft = {};
      if ("model" in p) recorded.model = p.model;
      if ("thinkingLevel" in p) recorded.thinkingLevel = p.thinkingLevel;
      if ("fastMode" in p) recorded.fastMode = p.fastMode;
      for (const listener of patchListeners) listener(recorded);
      return ok({ ok: true, entry: recorded });
    }
    if (method === "models.list") {
      return ok({ models: FOLDED_MODELS, routers: ROUTERS });
    }
    if (method === "models.get") {
      const p = (reqParams ?? {}) as { provider?: string; id?: string };
      const hit =
        FOLDED_MODELS.find((m) => m.provider === p.provider && m.id === p.id) ??
        FOLDED_MODELS.find((m) => m.provider === p.provider && m.foldedIds?.includes(p.id ?? ""));
      return ok({ model: hit ? { ...hit, id: p.id ?? hit.id } : null });
    }
    if (method === "onboard.status") {
      return ok({ providers: PROVIDERS });
    }
    if (method === "routing.get") {
      return ok({
        default: { models: ["google-antigravity/gemini-4-neon-xhigh", "cliproxy/claude-opus-5-5"] },
        rules: [],
        providerOrder: ["google-antigravity", "cliproxy"],
      });
    }
    if (method === "routing.test") {
      return ok({
        primary: { provider: "google-antigravity", model: "gemini-4-neon-xhigh" },
        fallbacks: ["cliproxy/claude-opus-5-5"],
        source: "default",
        effort: [{ model: "google-antigravity/gemini-4-neon-xhigh", level: "high", source: "model-default" }],
      });
    }
    if (method === "models.purposes.get") {
      return ok({ revision: 1, callMode: "chained", auto: { routable: true }, purposes: {} });
    }
    return baseRequest(method, reqParams as never);
  }) as typeof gw.request;
}

const gateway = createShellGateway();
installRuntime(gateway);
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const THREADS = createGalleryThreads();
const entry = chatPathForSessionKey(SESSION_KEY);

function GalleryChoice({ onRecord }: { onRecord: (patch: SessionOverridesDraft) => void }) {
  const { restoreModel, restoreChatChoice, restoreSettings } = useChatModel();
  const startedRef = useChatModelChatStartedRef();
  const sessionKeyRef = useChatModelSessionKeyRef();
  const queueRef = useChatModelSessionSettingsQueueRef();

  useEffect(() => {
    patchListeners.add(onRecord);
    startedRef.current = true;
    sessionKeyRef.current = SESSION_KEY;
    queueRef.current = (patch) => {
      onRecord({ ...patch });
      return true;
    };
    restoreModel(PIN);
    restoreChatChoice({ sessionKey: SESSION_KEY, pin: PIN, chosenBy: { by: "you" } as never });
    restoreSettings({
      thinkingLevel: INITIAL_EFFORT,
      thinkingLevelIsOverride: true,
      thinkingLevelSource: "session",
    });
    document.body.dataset.galleryReady = "1";
    return () => {
      patchListeners.delete(onRecord);
    };
  }, [onRecord, queueRef, restoreChatChoice, restoreModel, restoreSettings, sessionKeyRef, startedRef]);

  return null;
}

const noop = () => {};

function ChatPage() {
  const [lastPatch, setLastPatch] = useState<SessionOverridesDraft | null>(null);
  const onRecord = useCallback(
    (patch: SessionOverridesDraft) => setLastPatch((prev) => ({ ...(prev ?? {}), ...patch })),
    [],
  );

  return (
    <VoiceSettingsProvider>
      <ChatModelProvider agentId="main">
        <GalleryChoice onRecord={onRecord} />
        <GalleryChat messages={THREADS.long}>
          <div className="relative h-full min-h-0 min-w-0 w-full overflow-hidden">
            <div className="flex h-full min-h-0 flex-col">
              <Thread
                placeholder="Write a message..."
                agentName="main"
                onForkAtMessage={noop}
                onDeleteMessage={noop}
                onRewindToMessage={noop}
              />
            </div>
          </div>
        </GalleryChat>
        <pre data-gallery-last-patch className="sr-only">
          {JSON.stringify(lastPatch)}
        </pre>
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

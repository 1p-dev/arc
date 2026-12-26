/** @vitest-environment jsdom */

/**
 * The side chat's key is minted before its first message, so the server has no chat for it until one is sent, nor
 * after the chat was deleted. The real panel and the real Thread then show the opening line, never the text an opened
 * chat gets when it is gone, and the next message carries the page's brief again.
 */

import type { ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NO_MESSAGES: ThreadMessageLike[] = [];
const history = vi.hoisted(() => ({
  state: { loading: false, messageCount: 0, historyKey: "k", seededFromRevisitCache: false, sessionNotFound: true },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/monitors/hooks", async (importActual) => ({
  ...(await importActual<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [{ id: "main", name: "Lumi", isDefault: true }],
}));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", async (importActual) => {
  const { AudioRecordingProvider } = await import("@/contexts/AudioRecordingContext");
  function EmptyChat({ children }: { children: ReactNode }) {
    const runtime = useExternalStoreRuntime({
      messages: NO_MESSAGES,
      isRunning: false,
      convertMessage: (m: ThreadMessageLike) => m,
      onNew: async () => {},
    });
    return (
      <AssistantRuntimeProvider runtime={runtime}>
        <AudioRecordingProvider onSendAudio={async () => {}} onSendAudioChunk={async () => {}}>
          {children}
        </AudioRecordingProvider>
      </AssistantRuntimeProvider>
    );
  }
  return {
    ...(await importActual<typeof import("@/components/assistant-ui/AgentRuntimeProvider")>()),
    AgentRuntimeProvider: EmptyChat,
    useChatHistoryState: () => history.state,
  };
});

import { TooltipProvider } from "@/components/ui/tooltip";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";
import { SiteAssistProvider, takeSiteAssistTurn, useSiteAssist } from "@/site-assist/SiteAssistContext";
import SiteAssistPanel from "@/site-assist/SiteAssistPanel";

const STORAGE_KEY = "player-one.siteAssist.v1";
const SAVED_KEY = "agent:main:aa:saved";
const OPENING_LINE = /I can see the page you're working in/;
const GONE = /This chat is no longer available/;

let assist: ReturnType<typeof useSiteAssist>;
function Probe() {
  assist = useSiteAssist();
  return null;
}

async function openSideChat() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceSettingsProvider>
          <TooltipProvider>
            <MemoryRouter>
              <ProjectProvider>
                <SessionProvider>
                  <SiteAssistProvider>
                    <Probe />
                    <SiteAssistPanel />
                  </SiteAssistProvider>
                </SessionProvider>
              </ProjectProvider>
            </MemoryRouter>
          </TooltipProvider>
        </VoiceSettingsProvider>
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    assist.open();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

beforeEach(() => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ sessionKey: SAVED_KEY, bootstrapped: true }));
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("the side chat when the server has no chat for its key", () => {
  it("shows the opening line and keeps the key, so a draft stays with it", async () => {
    history.state = { ...history.state, sessionNotFound: true };
    await openSideChat();
    expect(screen.queryByText(GONE)).toBeNull();
    expect(screen.getByText(OPENING_LINE)).toBeTruthy();
    expect(assist.sessionKey).toBe(SAVED_KEY);
  });

  it("sends the page's brief again with the next message", async () => {
    takeSiteAssistTurn();
    expect(takeSiteAssistTurn().surfaceChanged).toBe(false);
    history.state = { ...history.state, sessionNotFound: true };
    await openSideChat();
    expect(takeSiteAssistTurn().surfaceChanged).toBe(true);
  });

  it("leaves a chat the server has as it is", async () => {
    takeSiteAssistTurn();
    history.state = { ...history.state, sessionNotFound: false };
    await openSideChat();
    expect(takeSiteAssistTurn().surfaceChanged).toBe(false);
  });
});

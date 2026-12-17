/** @vitest-environment jsdom */
/**
 * A thread that centres when empty (`centerOnEmpty`) and opens with rows already there: its empty branch never
 * mounts, so the rows and what leads them must still show. An Inbox entry with replies opens this way, its card as
 * the thread's `leading`.
 */
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Thread from "@/components/assistant-ui/thread";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AudioRecordingProvider } from "@/contexts/AudioRecordingContext";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

const AT = new Date(Date.now() - 5 * 60_000);
const REPLY: ThreadMessageLike = { id: "u1", role: "user", content: [{ type: "text", text: "What comes first?" }], createdAt: AT };

function Chat({ children, messages }: { children: ReactNode; messages: ThreadMessageLike[] }) {
  const runtime = useExternalStoreRuntime({
    messages,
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

function open(messages: ThreadMessageLike[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <VoiceSettingsProvider>
        <TooltipProvider>
          <MemoryRouter>
            <ProjectProvider>
              <SessionProvider>
                <ChatModelProvider agentId="main">
                  <Chat messages={messages}>
                    <Thread
                      placeholder="Ask about this..."
                      centerOnEmpty
                      emptyNotice={<div data-testid="lead">The card</div>}
                      leading={<div data-testid="lead">The card</div>}
                    />
                  </Chat>
                </ChatModelProvider>
              </SessionProvider>
            </ProjectProvider>
          </MemoryRouter>
        </TooltipProvider>
      </VoiceSettingsProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a thread that centres when empty", () => {
  it("shows its rows and what leads them when it opens with rows", () => {
    const view = open([REPLY]);
    const leads = screen.getAllByTestId("lead");
    expect(leads).toHaveLength(1);
    // Not inside a hidden (centred) transcript.
    expect(leads[0].closest(".hidden")).toBeNull();
    expect(view.container.querySelector('[data-message-id="u1"]')?.closest(".hidden")).toBeNull();
  });

  it("draws the empty content once, and not a hidden copy of what leads rows, when it opens empty", () => {
    open([]);
    const leads = screen.getAllByTestId("lead");
    expect(leads).toHaveLength(1);
    expect(leads[0].closest(".hidden")).toBeNull();
  });
});

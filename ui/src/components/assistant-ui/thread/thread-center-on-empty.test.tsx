/** @vitest-environment jsdom */
/**
 * A thread that centres when empty (`centerOnEmpty`) and opens with rows already there: its empty branch never
 * mounts, so the rows and what leads them must still show. An Inbox entry with replies opens this way, its card as
 * the thread's `leading`.
 */
import type { ReactNode } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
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

/** The Inbox entry's use: its card as the empty content and as what leads rows. */
const ENTRY = {
  emptyNotice: <div data-testid="lead">The card</div>,
  leading: <div data-testid="lead">The card</div>,
};

function tree(messages: ThreadMessageLike[], props: { emptyNotice?: ReactNode; leading?: ReactNode }, queryClient: QueryClient) {
  return (
    <QueryClientProvider client={queryClient}>
      <VoiceSettingsProvider>
        <TooltipProvider>
          <MemoryRouter>
            <ProjectProvider>
              <SessionProvider>
                <ChatModelProvider agentId="main">
                  <Chat messages={messages}>
                    <Thread placeholder="Ask about this..." centerOnEmpty {...props} />
                  </Chat>
                </ChatModelProvider>
              </SessionProvider>
            </ProjectProvider>
          </MemoryRouter>
        </TooltipProvider>
      </VoiceSettingsProvider>
    </QueryClientProvider>
  );
}

function open(messages: ThreadMessageLike[], props: { emptyNotice?: ReactNode; leading?: ReactNode } = ENTRY) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(tree(messages, props, queryClient));
  return { ...view, update: (next: ThreadMessageLike[]) => view.rerender(tree(next, props, queryClient)) };
}

/** The transcript's rows area: hidden while the thread is centred. */
function transcript(container: HTMLElement): Element {
  const content = container.querySelector("[data-thread-spacer]")?.previousElementSibling;
  if (!content) throw new Error("no transcript content");
  return content;
}

beforeEach(() => {
  // jsdom lays nothing out and has no scrollTo; the thread pins its end with it once rows come.
  if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = () => {};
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

describe("a new chat (centred when empty, nothing leading its rows)", () => {
  it("stays centred while empty and leaves the centre on its first send", async () => {
    const view = open([], {});
    // Centred: the home notices' slot is drawn and the rows area is hidden.
    expect(view.container.querySelector("[data-home-notices-slot]")).not.toBeNull();
    expect(transcript(view.container).className).toContain("hidden");

    view.update([REPLY]);
    await waitFor(() => expect(view.container.querySelector('[data-message-id="u1"]')).not.toBeNull());
    expect(view.container.querySelector("[data-home-notices-slot]")).toBeNull();
    expect(transcript(view.container).className).not.toContain("hidden");
  });
});

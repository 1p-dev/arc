/** @vitest-environment jsdom */

/**
 * The card a chat shows while its stored settings can't be read: what it says and what each button does, and the real
 * Thread around it, with and without rows.
 */

import { useEffect, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DamagedChat } from "@/lib/damaged-chat";

const KEY = "agent:shop-coder:aa:chat-1";

const state = vi.hoisted(() => {
  const request = vi.fn();
  const startNewConversation = vi.fn();
  return {
    request,
    startAgentChat: vi.fn(),
    startNewConversation,
    // One object each for the whole file, as in the app: an effect that depends on a new one runs after every render.
    gateway: { status: "connected", features: null, request, on: () => () => {}, onStatus: () => () => {} },
    siteAssist: { startNewConversation },
    surface: "webchat",
    damagedChat: null as { replaceable: boolean } | null,
    messageCount: 0,
  };
});

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useStartAgentChat", () => ({ useStartAgentChat: () => state.startAgentChat }));
vi.mock("@/gateway/hooks", async (importActual) => ({
  ...(await importActual<typeof import("@/gateway/hooks")>()),
  useGateway: () => state.gateway,
}));
vi.mock("@/site-assist/SiteAssistContext", async (importActual) => ({
  ...(await importActual<typeof import("@/site-assist/SiteAssistContext")>()),
  useOptionalSiteAssist: () => state.siteAssist,
}));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", async (importActual) => ({
  ...(await importActual<typeof import("@/components/assistant-ui/AgentRuntimeProvider")>()),
  useChatPresenceSurface: () => state.surface,
  useChatHistoryState: () => ({
    loading: false,
    messageCount: state.messageCount,
    historyKey: "k",
    seededFromRevisitCache: false,
    sessionNotFound: false,
    damagedChat: state.damagedChat,
  }),
}));

import Thread from "@/components/assistant-ui/thread";
import { DamagedChatCard } from "@/components/assistant-ui/thread/DamagedChatCard";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AudioRecordingProvider } from "@/contexts/AudioRecordingContext";
import { ChatModelProvider, useChatModel } from "@/contexts/ChatModelContext";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";

const TITLE = "This chat's settings are damaged";
const REPLACE_TEXT = "Arc can't read this chat's settings, so it didn't run. Start a new chat to carry on.";
const RESET_TEXT =
  "Arc can't read this chat's settings, so it didn't run. Resetting starts a new conversation here; the old messages " +
  "stay on Arc's disk, but after that no page in Arc opens them. The chat's settings go back to their defaults, so " +
  "another account pool may pay. It may also be allowed to run more commands than before.";

function renderCard(damagedChat: DamagedChat) {
  return render(
    <MemoryRouter>
      <DamagedChatCard damagedChat={damagedChat} sessionKey={KEY} />
    </MemoryRouter>,
  );
}

async function press(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.surface = "webchat";
  state.damagedChat = null;
  state.messageCount = 0;
  state.request.mockResolvedValue({ ok: true, payload: {} });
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
});

describe("a damaged chat that a new one can replace", () => {
  it("opens a new chat with the same agent and never resets this one", async () => {
    renderCard({ replaceable: true });
    expect(screen.getByText(TITLE)).toBeInTheDocument();
    expect(screen.getByText(REPLACE_TEXT)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reset this chat" })).toBeNull();

    await press("Start a new chat");

    expect(state.startAgentChat.mock.calls).toEqual([["shop-coder"]]);
    expect(state.request).not.toHaveBeenCalled();
  });

  it("starts the new chat inside the Help sidebar when it stands there", async () => {
    state.surface = "site-assist";
    renderCard({ replaceable: true });

    await press("Start a new chat");

    expect(state.startNewConversation).toHaveBeenCalledTimes(1);
    expect(state.startAgentChat).not.toHaveBeenCalled();
  });
});

describe("a damaged chat that can only be reset", () => {
  it("says what the reset costs, and resets with the flag that says so", async () => {
    renderCard({ replaceable: false });
    expect(screen.getByText(TITLE)).toBeInTheDocument();
    expect(screen.getByText(RESET_TEXT)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start a new chat" })).toBeNull();

    await press("Reset this chat");

    expect(state.request.mock.calls).toEqual([
      ["sessions.reset", { key: KEY, reason: "reset", replaceDamagedSettings: true }],
    ]);
    expect(state.startAgentChat).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the runtime's sentence when the reset is refused, and takes it away on the next try", async () => {
    state.request.mockResolvedValueOnce({
      ok: false,
      error: { code: "INVALID_REQUEST", message: "Only the operator can reset this chat." },
    });
    renderCard({ replaceable: false });

    await press("Reset this chat");
    expect(screen.getByRole("alert")).toHaveTextContent("Only the operator can reset this chat.");

    await press("Reset this chat");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says its own line when there is no answer", async () => {
    state.request.mockRejectedValueOnce(new Error("not connected"));
    renderCard({ replaceable: false });

    await press("Reset this chat");

    expect(screen.getByRole("alert")).toHaveTextContent("Could not reset this chat. Try again.");
  });
});

describe("the thread of a damaged chat", () => {
  const ROW: ThreadMessageLike = {
    id: "u1",
    role: "user",
    content: [{ type: "text", text: "Is the studio open on Thursday?" }],
    createdAt: new Date(Date.now() - 5 * 60_000),
  };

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

  /** The chat's model was changed for it earlier, which the message box says until it is dismissed. */
  function ModelWasSwitched() {
    const { restoreRepinNotice } = useChatModel();
    useEffect(() => {
      restoreRepinNotice?.({ oldModel: "openai/gpt-6-sol", newModel: "openai/gpt-6-luna", reason: "No longer enabled", at: 1 });
    }, [restoreRepinNotice]);
    return null;
  }

  function openThread(messages: ThreadMessageLike[], beside: ReactNode = null) {
    state.messageCount = messages.length;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={queryClient}>
        <VoiceSettingsProvider>
          <TooltipProvider>
            <MemoryRouter>
              <ProjectProvider>
                <SessionProvider>
                  <ChatModelProvider agentId="shop-coder">
                    {beside}
                    <Chat messages={messages}>
                      <Thread placeholder="Write to Shop Coder..." />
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

  it("shows the card in place of the empty chat's hint, and keeps the message box", () => {
    state.damagedChat = { replaceable: true };
    const { container } = openThread([]);
    expect(container.querySelectorAll("[data-damaged-chat]")).toHaveLength(1);
    expect(screen.queryByText("No messages yet.")).toBeNull();
    expect(container.querySelector(".composer-root textarea")).not.toBeNull();
  });

  it("shows the card once, under the rows it still has", () => {
    state.damagedChat = { replaceable: false };
    const { container } = openThread([ROW]);
    const cards = container.querySelectorAll("[data-damaged-chat]");
    expect(cards).toHaveLength(1);
    const row = container.querySelector('[data-message-id="u1"]');
    expect(row).not.toBeNull();
    expect(row!.compareDocumentPosition(cards[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("draws no model picker and no account pool icon, which a healthy chat has", () => {
    const healthy = openThread([ROW]);
    expect(healthy.container.querySelector("[data-composer-model]")).not.toBeNull();
    expect(healthy.container.querySelector("[data-composer-pool]")).not.toBeNull();
    expect(healthy.container.querySelector("[data-damaged-chat]")).toBeNull();
    cleanup();

    state.damagedChat = { replaceable: true };
    const damaged = openThread([ROW]);
    expect(damaged.container.querySelector("[data-composer-model]")).toBeNull();
    expect(damaged.container.querySelector("[data-composer-pool]")).toBeNull();
  });

  it("no longer says which model the chat was switched to, as a healthy chat does", () => {
    const healthy = openThread([ROW], <ModelWasSwitched />);
    expect(healthy.container.querySelector("[data-repin-notice]")).not.toBeNull();
    cleanup();

    state.damagedChat = { replaceable: true };
    const damaged = openThread([ROW], <ModelWasSwitched />);
    expect(damaged.container.querySelector("[data-damaged-chat]")).not.toBeNull();
    expect(damaged.container.querySelector("[data-repin-notice]")).toBeNull();
  });
});

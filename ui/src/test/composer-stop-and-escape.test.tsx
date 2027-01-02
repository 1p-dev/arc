/** @vitest-environment jsdom */

/**
 * Stop and Esc in the message box: when they stop something, and what they leave in the box.
 *
 * Drawn with the real provider, the real message box and the real chat library, because the library acts on a cancel
 * too: it takes the last message out of the thread and puts it into an empty box. Only the chat's sync is a stand-in,
 * so a test says what the server did and when.
 */

import { useSyncExternalStore, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SESSION_KEY = "agent:main:aa:stop-and-escape";

type Row = { role: "user" | "assistant"; content: string; messageId: string; createdAt: Date };
type ChatState = {
  messages: Row[];
  isRunning: boolean;
  /** An agent on another installation may still answer until then. */
  a2aRepliesAllowedUntil?: number | null;
  /** The chat waits for an account to reset. */
  cooldownWait?: { until: string; queuedCount: number } | null;
};

const chatHooks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const store = {
    state: { messages: [], isRunning: false } as ChatState,
    set(patch: Partial<ChatState>) {
      store.state = { ...store.state, ...patch };
      for (const listener of listeners) listener();
    },
    get: () => store.state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    send: vi.fn(),
    cancel: vi.fn(),
    /** Hands a refused message's words back, as the chat's sync does. */
    handBack: (_text: string) => {},
  };
  return store;
});

vi.mock("@/hooks/useChatSync", () => {
  const ignore = () => {};
  const still = {
    queuedMessages: [],
    queuedCount: 0,
    isCompacting: false,
    isLoadingHistory: false,
    initialHistoryReady: true,
    isQueuePaused: false,
    modelOverride: null,
    sessionThinkingLevel: null,
    sessionThinkingLevelIsOverride: null,
    sessionFastMode: null,
    sessionModelFallback: null,
    hasMoreOlder: false,
    loadOlder: async () => false,
    sendMessage: async (text: string) => chatHooks.send(text),
    cancelRun: async () => chatHooks.cancel(),
    enqueueSessionSettingsChange: ignore,
    removeQueuedMessage: ignore,
    updateQueuedMessage: ignore,
    moveQueuedMessage: ignore,
    clearQueuedMessages: ignore,
    editingQueuedId: null,
    startEditingQueued: ignore,
    stopEditingQueued: ignore,
    pauseQueue: ignore,
    resumeQueue: ignore,
  };
  return {
    useChatSync: (_key: string, options: { onInlineUserTurnRejected?: (text: string) => void }) => {
      chatHooks.handBack = (text) => options.onInlineUserTurnRejected?.(text);
      return { ...still, ...useSyncExternalStore(chatHooks.subscribe, chatHooks.get) };
    },
  };
});

const session = vi.hoisted(() => ({ setChatActive: () => {} }));
vi.mock("@/contexts/SessionContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/SessionContext")>()),
  useSession: () => session,
}));
const gateway = vi.hoisted(() => ({
  status: "connected",
  error: null,
  request: async () => ({ ok: true, payload: {} }),
  on: () => () => {},
  onStatus: () => () => {},
}));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
  useFeatures: () => null,
}));
vi.mock("@/gateway/sessionIndexReadCache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/sessionIndexReadCache")>()),
  useSessionIndexEntry: () => undefined,
  useSessionIndexRead: () => ({ answered: 1, failed: false, failedRequest: 0, start: null, readAgain: () => {} }),
}));
vi.mock("@/gateway/voiceGatewayApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/voiceGatewayApi")>()),
  useVoiceEnabled: () => false,
}));
const roster = vi.hoisted(() => ({ agents: [] as Array<{ id: string; name: string; executionKind: string }> }));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => roster.agents,
}));
vi.mock("@/monitors/projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/projects")>()),
  DEFAULT_PROJECT_ID: "default",
  stampSessionProject: vi.fn(),
}));
vi.mock("@/contexts/ChatModelContext", async () => ({
  ...(await import("@/test/helpers/chat-model-context")).chatModelContextMock(),
  useChatModelOptional: () => undefined,
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, allProjects: false, scopeProjectId: undefined }),
}));
vi.mock("@/contexts/VoiceSettingsContext", () => ({
  useVoiceSettings: () => ({
    settings: {
      autoSubmitEnabled: false,
      autoSubmitSensitivity: "balanced",
      continueListeningEnabled: false,
      recordingInputDeviceId: "",
    },
    update: () => {},
  }),
}));
vi.mock("@/hooks/useAudioRecorder", () => ({
  useAudioRecorder: () => [
    { phase: "idle", streaming: false, elapsedMs: 0, level: 0 },
    { start: vi.fn(), stop: vi.fn(), cancel: vi.fn(), pause: vi.fn(), resume: vi.fn(), setInputDevice: vi.fn() },
  ],
}));
vi.mock("@/hooks/useSpeakBackMode", () => ({
  useSpeakBackMode: () => ({ enabled: false, loading: false, updating: false, setEnabled: () => {} }),
}));
vi.mock("@/hooks/useStartAgentChat", () => ({ useStartAgentChat: () => () => {} }));
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useSurfacePresence", () => ({ useSurfacePresence: () => undefined }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
// What the message box draws beside its text and its Stop.
vi.mock("@/components/assistant-ui/thread/queued-messages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/assistant-ui/thread/queued-messages")>()),
  QueuedMessagesPanel: () => null,
}));
vi.mock("@/components/sharing/WakeCardSlot", () => ({ WakeCardSlot: () => null }));
vi.mock("@/components/chat/AudioRecorder", () => ({ AudioRecorder: () => null }));
vi.mock("@/components/chat/SlashCommandPalette", () => ({ SlashCommandPalette: () => null }));
vi.mock("@/components/chat/ApiKeyExposureWarning", () => ({ ApiKeyExposureWarningDialog: () => null }));
vi.mock("@/components/chat/model-picker/ChatModelNotices", () => ({ ChatModelNotices: () => null }));
vi.mock("@/components/chat/ComposerActionTooltip", () => ({
  ComposerActionTooltip: ({ children }: { children: ReactNode }) => children,
}));

import { AgentRuntimeProvider } from "@/components/assistant-ui/AgentRuntimeProvider";
import { Composer } from "@/components/assistant-ui/thread/composer";

let rows = 0;
const row = (role: Row["role"], content: string, createdAt = new Date()): Row => ({
  role,
  content,
  messageId: `row-${(rows += 1)}`,
  createdAt,
});

/** The person's message reaches the thread; the page knows of no run for it yet. */
const taken = (text: string) => chatHooks.set({ messages: [...chatHooks.get().messages, row("user", text)] });

/** Stop, as the chat's sync does it: the run is over, and the saved message, with its own id and time, is read back. */
const stopped = () => {
  const { messages } = chatHooks.get();
  const last = messages.at(-1);
  chatHooks.set({
    isRunning: false,
    messages: last?.role === "user" ? [...messages.slice(0, -1), row("user", last.content)] : [...messages],
  });
};

const box = () => document.querySelector<HTMLTextAreaElement>("form textarea")!;
const stopButton = () => screen.queryByRole("button", { name: "Stop reply" });
/** Every task the page and the library put off has run. */
const settled = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 50))));

async function openChat() {
  render(
    <MemoryRouter>
      <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY}>
        <Composer started keyboardOpen={false} hideAttachments hideSpeakBack hideVoiceCall hideVoiceMessage hideModelControls />
      </AgentRuntimeProvider>
    </MemoryRouter>,
  );
  await settled();
}

async function type(text: string) {
  await act(async () => void fireEvent.change(box(), { target: { value: text } }));
  await waitFor(() => expect(box().value).toBe(text));
}

async function send(text: string) {
  await type(text);
  const before = chatHooks.send.mock.calls.length;
  await act(async () => void fireEvent.keyDown(box(), { key: "Enter", code: "Enter" }));
  await waitFor(() => expect(chatHooks.send).toHaveBeenCalledTimes(before + 1));
  await settled();
}

async function pressStop() {
  await act(async () => void fireEvent.click(stopButton()!));
  await settled();
}

async function pressEscape() {
  await act(async () => void fireEvent.keyDown(box(), { key: "Escape", code: "Escape" }));
  await settled();
}

/** A person's message from an hour ago: no reply is on its way to it any more. */
const old = (text: string) => row("user", text, new Date(Date.now() - 3_600_000));

beforeEach(() => {
  localStorage.clear();
  roster.agents = [{ id: "main", name: "Mia", executionKind: "embedded" }];
  chatHooks.state = { messages: [], isRunning: false };
  chatHooks.send.mockReset().mockImplementation(taken);
  chatHooks.cancel.mockReset().mockImplementation(stopped);
});
afterEach(cleanup);

describe("the Stop button", () => {
  it("is offered for a message just sent, and goes once it is pressed", async () => {
    await openChat();
    expect(stopButton()).toBeNull();
    await send("Check the rates");
    expect(stopButton()).not.toBeNull();

    await pressStop();
    expect(chatHooks.cancel).toHaveBeenCalledTimes(1);
    // The person's message is still the last one, and seconds old.
    expect(chatHooks.get().messages.at(-1)).toMatchObject({ role: "user", content: "Check the rates" });
    expect(stopButton()).toBeNull();
  });

  it("is offered again for the next message", async () => {
    await openChat();
    await send("Check the rates");
    await pressStop();
    expect(stopButton()).toBeNull();

    await send("Then the times");
    expect(stopButton()).not.toBeNull();
  });

  it("comes back when the run it was pressed for starts after all", async () => {
    await openChat();
    await send("Check the rates");
    await pressStop();
    expect(stopButton()).toBeNull();

    await act(async () => chatHooks.set({ isRunning: true }));
    expect(stopButton()).not.toBeNull();
    await pressStop();
    expect(chatHooks.cancel).toHaveBeenCalledTimes(2);
    expect(stopButton()).toBeNull();
  });
});

describe("Esc in the message box", () => {
  const states: Array<[string, boolean, () => Partial<ChatState>]> = [
    ["an idle chat", false, () => ({})],
    ["an idle chat that ends on the person's message", false, () => ({ messages: [old("Check the rates")] })],
    ["a running reply", true, () => ({ messages: [old("Check the rates")], isRunning: true })],
    ["a message just sent, before the page knows of its run", true, () => ({ messages: [row("user", "Check the rates")] })],
    [
      "a chat that waits for an agent on another installation",
      true,
      () => {
        roster.agents = [{ id: "main", name: "Acme Researcher", executionKind: "a2a" }];
        return { messages: [old("Check the rates")], a2aRepliesAllowedUntil: Date.now() + 60_000 };
      },
    ],
    [
      "a chat that waits for an account to reset",
      true,
      () => ({
        messages: [old("Check the rates")],
        cooldownWait: { until: new Date(Date.now() + 60_000).toISOString(), queuedCount: 1 },
      }),
    ],
  ];

  describe.each(states)("%s", (_name, offered, given) => {
    it.each([
      ["an empty box", ""],
      ["a draft in the box", "And the times"],
    ])("stops something only where the button is offered, and leaves the box alone, with %s", async (_box, draft) => {
      chatHooks.state = { ...chatHooks.state, ...given() };
      await openChat();
      if (draft) await type(draft);
      expect(stopButton() !== null).toBe(offered);

      await pressEscape();
      expect(chatHooks.cancel).toHaveBeenCalledTimes(offered ? 1 : 0);
      expect(box().value).toBe(draft);
    });
  });

  it("works again when the run that was stopped starts after all", async () => {
    await openChat();
    await send("Check the rates");
    await pressEscape();
    expect(stopButton()).toBeNull();
    await pressEscape();
    expect(chatHooks.cancel).toHaveBeenCalledTimes(1);

    await act(async () => chatHooks.set({ isRunning: true }));
    await pressEscape();
    expect(chatHooks.cancel).toHaveBeenCalledTimes(2);
  });
});

describe("the message box after a real Stop", () => {
  it.each([
    ["the button", pressStop],
    ["Esc", pressEscape],
  ])("does not get the stopped message back, and keeps a draft, by %s", async (_by, stop) => {
    await openChat();
    await send("Check the rates");
    await stop();
    expect(chatHooks.cancel).toHaveBeenCalledTimes(1);
    expect(box().value).toBe("");

    await send("Then the times");
    await type("And the");
    await stop();
    expect(chatHooks.cancel).toHaveBeenCalledTimes(2);
    expect(box().value).toBe("And the");
  });
});

describe("a refused message's words, put back into the box", () => {
  /** The server takes its time, then refuses: the words go back into the box once the box is seen empty. */
  function refuseNext() {
    let refuse = () => {};
    chatHooks.send.mockImplementationOnce(
      (text: string) =>
        new Promise((resolve) => {
          refuse = () => {
            chatHooks.handBack(text);
            resolve("refused");
          };
        }),
    );
    return async () => {
      await waitFor(() => expect(box().value).toBe(""));
      await act(async () => refuse());
      await settled();
    };
  }

  it("stay after Esc and then Enter", async () => {
    const refused = refuseNext();
    await openChat();
    await type("Check the rates");
    await act(async () => void fireEvent.keyDown(box(), { key: "Escape", code: "Escape" }));
    await act(async () => void fireEvent.keyDown(box(), { key: "Enter", code: "Enter" }));
    await waitFor(() => expect(chatHooks.send).toHaveBeenCalledTimes(1));
    await refused();
    expect(box().value).toBe("Check the rates");
  });

  it("stay when Stop was pressed while the message was on its way", async () => {
    const refused = refuseNext();
    chatHooks.state = { messages: [], isRunning: true };
    await openChat();
    await send("Check the rates");
    await pressStop();
    await refused();
    expect(box().value).toBe("Check the rates");
  });
});

/** @vitest-environment jsdom */

/**
 * Tests the real Composer + real AgentRuntimeProvider + real @assistant-ui/react
 * runtime (none of @assistant-ui/react or @assistant-ui/store mocked) during
 * dictation when trailing events arrive before @assistant-ui/tap's MessageChannel
 * macrotask flushes:
 *   (a) trailing final + closed in the same task -> sends whole text once, no draft left
 *   (b) trailing final + closed in two consecutive tasks -> sends whole text once, no draft left
 *   (c1) tap in stopping wait + trailing final & closed in same task -> full text in box, nothing sent
 *   (c2) tap in stopping wait + trailing final & closed in two tasks -> full text in box, nothing sent
 *   (d) two rapid pieces while listening -> both stay and auto-send is not paused
 *   (e1) cursor at end in focused textarea during tap + late piece + closed -> caret ends after late words
 *   (e2) cursor in middle of existing text with two rapid pieces -> words land in spot and caret follows
 *   (f) user types or deletes directly before a piece arrives (chunked & live) -> edits stay, auto-send pauses
 */

import { useSyncExternalStore, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DictationServerEvent } from "@/gateway/voiceDictationApi";
import { readComposerDraft, removeComposerDraft, writeComposerDraft } from "@/lib/composer-drafts";

const SESSION_KEY = "agent:main:aa:dictation-fresh-text";

type Row = { role: "user" | "assistant"; content: string; messageId: string; createdAt: Date };
type ChatState = {
  messages: Row[];
  isRunning: boolean;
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
  };
  return store;
});

const gatewayMock = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  let mode: "chunked" | "live" = "chunked";
  let nextId = 1;
  let currentId = "dict-1";
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const client = {
    status: "connected",
    error: null,
    request: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      requests.push({ method, params });
      if (method === "voice.dictation.start") {
        currentId = `dict-${nextId++}`;
        return {
          ok: true,
          payload:
            mode === "live"
              ? {
                  dictationId: currentId,
                  mode: "live",
                  provider: "xai",
                  providerName: "xAI",
                  model: "grok-voice-transcribe-2.0",
                  language: "en",
                  maxDurationMs: 300_000,
                }
              : {
                  dictationId: currentId,
                  mode: "chunked",
                  provider: "player-one-voice",
                  providerName: "Player One Voice",
                  model: "whisper-large-v3-turbo",
                  chunkMs: 3_500,
                  maxDurationMs: 300_000,
                },
        };
      }
      return { ok: true, payload: { ok: true } };
    }),
    on: vi.fn((event: string, fn: (payload: unknown) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
      return () => {
        set?.delete(fn);
      };
    }),
    onStatus: vi.fn(() => () => {}),
  };
  return {
    client,
    requests,
    setMode(m: "chunked" | "live") {
      mode = m;
    },
    getCurrentId: () => currentId,
    reset() {
      mode = "chunked";
      nextId = 1;
      currentId = "dict-1";
      requests.length = 0;
      listeners.clear();
      client.request.mockClear();
      client.on.mockClear();
    },
    emitDictation(event: DictationServerEvent) {
      const set = listeners.get("voice.dictation.event");
      if (!set) return;
      for (const fn of set) fn(event);
    },
  };
});

const micMock = vi.hoisted(() => ({
  stop: vi.fn().mockResolvedValue(undefined),
  setInputDevice: vi.fn(),
  selectMode: vi.fn(),
  rms: 0,
}));

const voiceSettingsMock = vi.hoisted(() => ({
  autoSubmitEnabled: true,
  autoSubmitSensitivity: "quick" as "quick" | "balanced" | "patient",
}));

vi.mock("@/lib/dictation-mic", () => ({
  startDictationMic: vi.fn(async () => ({
    sampleLevels: (bars: Float32Array) => {
      bars.fill(micMock.rms);
      return micMock.rms;
    },
    setInputDevice: micMock.setInputDevice,
    selectMode: micMock.selectMode,
    stop: micMock.stop,
  })),
}));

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
    useChatSync: () => ({ ...still, ...useSyncExternalStore(chatHooks.subscribe, chatHooks.get) }),
  };
});

const session = vi.hoisted(() => ({ setChatActive: () => {} }));
vi.mock("@/contexts/SessionContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/SessionContext")>()),
  useSession: () => session,
}));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gatewayMock.client,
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
  useVoiceEnabled: () => true,
}));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [],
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
      composerMicMode: "dictate",
      autoSubmitEnabled: voiceSettingsMock.autoSubmitEnabled,
      autoSubmitSensitivity: voiceSettingsMock.autoSubmitSensitivity,
      continueListeningEnabled: false,
      pauseAfterHandsFreeTurns: 0,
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
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn(), warning: vi.fn(), success: vi.fn() }) }));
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

const waitReal = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Flush @assistant-ui/tap's MessageChannel commit first, then let requestAnimationFrame apply selection.
const settled = async () => {
  await act(async () => void (await waitReal(5)));
  await act(async () => void (await waitReal(35)));
};
const box = () => document.querySelector<HTMLTextAreaElement>("form textarea")!;

let canvasGetContextSpy: ReturnType<typeof vi.spyOn> | null = null;

beforeEach(() => {
  removeComposerDraft(SESSION_KEY);
  localStorage.clear();
  chatHooks.state = { messages: [], isRunning: false };
  chatHooks.send.mockReset();
  chatHooks.cancel.mockReset();
  gatewayMock.reset();
  micMock.stop.mockClear();
  micMock.setInputDevice.mockClear();
  micMock.selectMode.mockClear();
  micMock.rms = 0;
  voiceSettingsMock.autoSubmitEnabled = true;
  voiceSettingsMock.autoSubmitSensitivity = "quick";
  canvasGetContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({
    save: () => {},
    restore: () => {},
    scale: () => {},
    clearRect: () => {},
    beginPath: () => {},
    rect: () => {},
    roundRect: () => {},
    fill: () => {},
    fillStyle: "",
    globalAlpha: 1,
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext);
});

afterEach(() => {
  cleanup();
  canvasGetContextSpy?.mockRestore();
  canvasGetContextSpy = null;
  removeComposerDraft(SESSION_KEY);
  localStorage.clear();
});

async function openComposer() {
  const view = render(
    <MemoryRouter>
      <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY}>
        <Composer started keyboardOpen={false} hideAttachments hideSpeakBack hideVoiceCall hideModelControls />
      </AgentRuntimeProvider>
    </MemoryRouter>,
  );
  await settled();
  return view;
}

async function startDictationAndReachListening() {
  const micBtn = screen.getByTestId("composer-mic-button");
  await act(async () => {
    fireEvent.click(micBtn);
  });
  await waitFor(() => {
    const pill = screen.getByTestId("dictation-vu-pill");
    expect(pill.getAttribute("data-dictation-phase")).toBe("listening");
  });
}

async function driveIntoStoppingWithFirstChunk() {
  const id = gatewayMock.getCurrentId();
  // Speak briefly so speechDetectedRef becomes true.
  micMock.rms = 0.2;
  await act(async () => void (await waitReal(180)));
  // Emit first chunk and let tap flush it into the real textarea + draft persister.
  act(() => {
    gatewayMock.emitDictation({ kind: "final", dictationId: id, text: "Check the deploy logs" });
  });
  await waitFor(() => expect(box().value).toBe("Check the deploy logs"));
  // Go silent so Quick auto-send (1100 ms) enters stopping.
  micMock.rms = 0;
  await waitFor(
    () => {
      const pill = screen.getByTestId("dictation-vu-pill");
      expect(pill.getAttribute("data-dictation-phase")).toBe("stopping");
    },
    { timeout: 3_000 },
  );
  return id;
}

function emitTrailingFinalAndClosed(dictationId: string, delivery: "same-task" | "two-tasks") {
  if (delivery === "same-task") {
    act(() => {
      gatewayMock.emitDictation({ kind: "final", dictationId, text: "right now" });
      gatewayMock.emitDictation({ kind: "closed", dictationId, reason: "stopped" });
    });
    return Promise.resolve();
  }
  return act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        gatewayMock.emitDictation({ kind: "final", dictationId, text: "right now" });
      }, 0);
      setTimeout(() => {
        gatewayMock.emitDictation({ kind: "closed", dictationId, reason: "stopped" });
        resolve();
      }, 0);
    });
  });
}

describe("real Composer dictation fresh text & matching selection", () => {
  it("(a) same task: real handleSend sends whole text once and leaves no draft", async () => {
    const view = await openComposer();
    await startDictationAndReachListening();
    const id = await driveIntoStoppingWithFirstChunk();

    await emitTrailingFinalAndClosed(id, "same-task");
    await waitFor(() => expect(chatHooks.send).toHaveBeenCalledTimes(1));
    await settled();

    expect(chatHooks.send).toHaveBeenCalledWith("Check the deploy logs right now");
    expect(box().value).toBe("");
    expect(readComposerDraft(SESSION_KEY)).toBeNull();
    view.unmount();
    expect(readComposerDraft(SESSION_KEY)).toBeNull();
  });

  it("(b) two consecutive tasks: real handleSend sends whole text once and leaves no draft", async () => {
    const view = await openComposer();
    await startDictationAndReachListening();
    const id = await driveIntoStoppingWithFirstChunk();

    await emitTrailingFinalAndClosed(id, "two-tasks");
    await waitFor(() => expect(chatHooks.send).toHaveBeenCalledTimes(1));
    await settled();

    expect(chatHooks.send).toHaveBeenCalledWith("Check the deploy logs right now");
    expect(box().value).toBe("");
    expect(readComposerDraft(SESSION_KEY)).toBeNull();
    view.unmount();
    expect(readComposerDraft(SESSION_KEY)).toBeNull();
  });

  it("(c1) tap in stopping wait + trailing final & closed in same task: late words in box, nothing sent", async () => {
    await openComposer();
    await startDictationAndReachListening();
    const id = await driveIntoStoppingWithFirstChunk();

    const sign = screen.getByTestId("dictation-sending-countdown");
    await act(async () => {
      fireEvent.click(sign);
    });
    await emitTrailingFinalAndClosed(id, "same-task");
    await settled();

    expect(chatHooks.send).not.toHaveBeenCalled();
    expect(box().value).toBe("Check the deploy logs right now");
  });

  it("(c2) tap in stopping wait + trailing final & closed in two tasks: late words in box, nothing sent", async () => {
    await openComposer();
    await startDictationAndReachListening();
    const id = await driveIntoStoppingWithFirstChunk();

    const sign = screen.getByTestId("dictation-sending-countdown");
    await act(async () => {
      fireEvent.click(sign);
    });
    await emitTrailingFinalAndClosed(id, "two-tasks");
    await settled();

    expect(chatHooks.send).not.toHaveBeenCalled();
    expect(box().value).toBe("Check the deploy logs right now");
  });

  it("(d) two pieces directly after each other while listening: both stay and auto-send is not paused", async () => {
    await openComposer();
    await startDictationAndReachListening();
    const id = gatewayMock.getCurrentId();

    micMock.rms = 0.2;
    await act(async () => void (await waitReal(180)));

    act(() => {
      gatewayMock.emitDictation({ kind: "final", dictationId: id, text: "First sentence." });
      gatewayMock.emitDictation({ kind: "final", dictationId: id, text: "Second sentence." });
    });
    await waitFor(() => expect(box().value).toBe("First sentence. Second sentence."));

    // Silence must still auto-send the combined text once (auto-send was NOT paused by false user-edit detection).
    micMock.rms = 0;
    await waitFor(
      () => {
        const pill = screen.getByTestId("dictation-vu-pill");
        expect(pill.getAttribute("data-dictation-phase")).toBe("stopping");
      },
      { timeout: 3_000 },
    );
    act(() => {
      gatewayMock.emitDictation({ kind: "closed", dictationId: id, reason: "stopped" });
    });
    await waitFor(() => expect(chatHooks.send).toHaveBeenCalledTimes(1));
    await settled();
    expect(chatHooks.send).toHaveBeenCalledWith("First sentence. Second sentence.");
    expect(box().value).toBe("");
  });

  it("(e1) cursor at end in focused textarea during tap + late piece + closed: caret ends after late words", async () => {
    await openComposer();
    await startDictationAndReachListening();
    const id = await driveIntoStoppingWithFirstChunk();

    const sign = screen.getByTestId("dictation-sending-countdown");
    await act(async () => {
      fireEvent.click(sign);
    });
    // Keep textarea focused with caret at the end of chunk 1 while chunk 2 is still in flight.
    const el = box();
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);

    await emitTrailingFinalAndClosed(id, "same-task");
    await settled();

    const expected = "Check the deploy logs right now";
    expect(chatHooks.send).not.toHaveBeenCalled();
    expect(box().value).toBe(expected);
    expect(box().selectionStart).toBe(expected.length);
    expect(box().selectionEnd).toBe(expected.length);
  });

  it("(e2) cursor in middle of existing text with two rapid pieces: words land in exact spot and caret follows", async () => {
    voiceSettingsMock.autoSubmitEnabled = false;
    await openComposer();

    // Pre-fill existing text and place caret right in the middle: "Hello | world" (offset 6).
    const el = box();
    await act(async () => {
      fireEvent.change(el, { target: { value: "Hello  world" } });
    });
    await waitFor(() => expect(box().value).toBe("Hello  world"));
    el.focus();
    el.setSelectionRange(6, 6);

    await startDictationAndReachListening();
    const id = gatewayMock.getCurrentId();
    // Re-focus textarea at offset 6 after clicking mic button.
    el.focus();
    el.setSelectionRange(6, 6);

    act(() => {
      gatewayMock.emitDictation({ kind: "final", dictationId: id, text: "bright" });
      gatewayMock.emitDictation({ kind: "final", dictationId: id, text: "morning" });
    });
    await settled();

    expect(box().value).toBe("Hello bright morning world");
    // Caret must sit right after "morning" ("Hello bright morning".length === 20), not before it.
    expect(box().selectionStart).toBe("Hello bright morning".length);
    expect(box().selectionEnd).toBe("Hello bright morning".length);
  });

  it("(f) user types or deletes directly before a piece arrives (chunked and live): edits stay and auto-send pauses", async () => {
    for (const mode of ["chunked", "live"] as const) {
      cleanup();
      removeComposerDraft(SESSION_KEY);
      localStorage.clear();
      chatHooks.send.mockReset();
      gatewayMock.reset();
      gatewayMock.setMode(mode);
      micMock.rms = 0;
      voiceSettingsMock.autoSubmitEnabled = true;
      voiceSettingsMock.autoSubmitSensitivity = "quick";

      await openComposer();
      await startDictationAndReachListening();
      const id = gatewayMock.getCurrentId();

      micMock.rms = 0.2;
      await act(async () => void (await waitReal(180)));

      act(() => {
        gatewayMock.emitDictation({ kind: "final", dictationId: id, text: "Check the logs" });
      });
      await waitFor(() => expect(box().value).toBe("Check the logs"));

      // User edits (replaces/deletes and types) directly before the next piece arrives.
      const el = box();
      el.focus();
      const edited = mode === "chunked" ? "Check logs!" : "Check";
      await act(async () => {
        fireEvent.keyDown(el, { key: mode === "chunked" ? "!" : "Backspace" });
        fireEvent.change(el, { target: { value: edited } });
        // Immediately emit next piece right after user edit in the same task.
        gatewayMock.emitDictation({ kind: "final", dictationId: id, text: "please" });
      });
      await settled();

      expect(box().value).toContain(edited);
      expect(box().value).toContain("please");

      // Silence must NOT auto-send because user edited during the take.
      micMock.rms = 0;
      await act(async () => void (await waitReal(1_500)));
      expect(chatHooks.send).not.toHaveBeenCalled();
    }
  });

  it("(g1) Windows CRLF line endings in the box: moving the cursor after a piece keeps the moved cursor on the next piece instead of jumping to the stale pending selection", async () => {
    voiceSettingsMock.autoSubmitEnabled = false;
    await openComposer();

    // Start a take and emit text containing Windows CRLF; incoming CRLF is normalized to LF
    // so composer state and the DOM <textarea> agree.
    await startDictationAndReachListening();
    const id = gatewayMock.getCurrentId();
    act(() => {
      gatewayMock.emitDictation({ kind: "final", dictationId: id, text: "First line\r\nSecond line" });
    });
    await settled();

    // Normalized to LF in both composer state and textarea value.
    const el = box();
    expect(el.value).toBe("First line\nSecond line");

    // User moves the caret to offset 0 while the take is still open (dictationOpen === true),
    // then the next piece arrives.
    el.focus();
    el.setSelectionRange(0, 0);

    act(() => {
      gatewayMock.emitDictation({ kind: "final", dictationId: id, text: "more" });
    });
    await settled();

    // Piece appends at the dictation anchor and the user's moved cursor at 0 must NOT jump to the end.
    expect(box().value).toBe("First line\nSecond line more");
    expect(box().selectionStart).toBe(0);
    expect(box().selectionEnd).toBe(0);
  });

  it("(g2) Windows CRLF before cursor: appends after Alpha\\r\\nBeta at end and inserts dictated CRLF text before existing text without shifting or false user-edit", async () => {
    voiceSettingsMock.autoSubmitEnabled = false;
    // Part A: pre-existing draft with Windows CRLF before the cursor at the end.
    writeComposerDraft(SESSION_KEY, "Alpha\r\nBeta");
    await openComposer();
    await waitFor(() => expect(box().value).toBe("Alpha\nBeta"));

    const elA = box();
    elA.focus();
    elA.setSelectionRange(elA.value.length, elA.value.length);
    await startDictationAndReachListening();
    const idA = gatewayMock.getCurrentId();
    elA.focus();
    elA.setSelectionRange(elA.value.length, elA.value.length);

    act(() => {
      gatewayMock.emitDictation({ kind: "final", dictationId: idA, text: "Lead" });
    });
    await settled();

    // Must land after "Beta" (not one char early as "Alpha\nBet Lead a") with cursor at the end.
    expect(box().value).toBe("Alpha\nBeta Lead");
    expect(box().selectionStart).toBe("Alpha\nBeta Lead".length);
    expect(box().selectionEnd).toBe("Alpha\nBeta Lead".length);

    // Part B: dictated text containing CRLF inserted before existing text, followed by a second piece.
    cleanup();
    removeComposerDraft(SESSION_KEY);
    localStorage.clear();
    gatewayMock.reset();
    await openComposer();

    const elB = box();
    await act(async () => {
      fireEvent.change(elB, { target: { value: "tail" } });
    });
    await waitFor(() => expect(box().value).toBe("tail"));
    elB.focus();
    elB.setSelectionRange(0, 0);

    await startDictationAndReachListening();
    const idB = gatewayMock.getCurrentId();
    elB.focus();
    elB.setSelectionRange(0, 0);

    act(() => {
      gatewayMock.emitDictation({ kind: "final", dictationId: idB, text: "First\r\nSecond" });
    });
    await settled();
    expect(box().value).toBe("First\nSecond tail");
    expect(box().selectionStart).toBe("First\nSecond ".length);
    expect(box().selectionEnd).toBe("First\nSecond ".length);

    // Second piece must continue cleanly at the anchor without false user-edit detection or 1-char shift.
    act(() => {
      gatewayMock.emitDictation({ kind: "final", dictationId: idB, text: "next" });
    });
    await settled();
    expect(box().value).toBe("First\nSecond next tail");
    expect(box().selectionStart).toBe("First\nSecond next ".length);
    expect(box().selectionEnd).toBe("First\nSecond next ".length);
  });

  it("(g3) cursor in middle of existing text stays behind late piece when final and closed arrive in the same task", async () => {
    voiceSettingsMock.autoSubmitEnabled = false;
    await openComposer();

    const el = box();
    await act(async () => {
      fireEvent.change(el, { target: { value: "Hello  world" } });
    });
    await waitFor(() => expect(box().value).toBe("Hello  world"));
    el.focus();
    el.setSelectionRange(6, 6);

    await startDictationAndReachListening();
    const id = gatewayMock.getCurrentId();
    el.focus();
    el.setSelectionRange(6, 6);

    const stopBtn = screen.getByRole("button", { name: "Stop dictating" });
    await act(async () => {
      fireEvent.click(stopBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      gatewayMock.emitDictation({ kind: "final", dictationId: id, text: "bright" });
      gatewayMock.emitDictation({ kind: "closed", dictationId: id, reason: "stopped" });
    });
    await settled();

    expect(box().value).toBe("Hello bright world");
    expect(box().selectionStart).toBe("Hello bright".length);
    expect(box().selectionEnd).toBe("Hello bright".length);
  });

  it("(g4) Cancel after an edit during a take does not move a cursor the person sets while the microphone closes", async () => {
    voiceSettingsMock.autoSubmitEnabled = false;
    await openComposer();

    await startDictationAndReachListening();
    const id = gatewayMock.getCurrentId();
    act(() => {
      gatewayMock.emitDictation({ kind: "final", dictationId: id, text: "Hello" });
    });
    await settled();
    expect(box().value).toBe("Hello");

    // User edits the text during the take, leaving cursor at the end (11).
    const el = box();
    el.focus();
    await act(async () => {
      fireEvent.keyDown(el, { key: "d" });
      fireEvent.change(el, { target: { value: "Hello world" } });
    });
    await waitFor(() => expect(box().value).toBe("Hello world"));
    el.setSelectionRange(11, 11);

    // Hold mic.stop() open so the person moves their cursor while the microphone is closing.
    let resolveMicStop!: () => void;
    micMock.stop.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveMicStop = resolve;
        }),
    );

    const cancelBtn = screen.getByRole("button", { name: "Cancel dictation" });
    await act(async () => {
      fireEvent.click(cancelBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Person moves the cursor to offset 3 while the microphone is closing.
    el.focus();
    el.setSelectionRange(3, 3);
    expect(el.selectionStart).toBe(3);

    // Microphone finishes closing and phase transitions to idle: cursor must stay at 3.
    await act(async () => {
      resolveMicStop();
      await Promise.resolve();
      await Promise.resolve();
    });
    await settled();

    expect(box().value).toBe("Hello world");
    expect(box().selectionStart).toBe(3);
    expect(box().selectionEnd).toBe(3);
  });
});

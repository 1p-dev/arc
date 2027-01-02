/** @vitest-environment jsdom */

/**
 * Re-review must-fix #1: picking Run on = Arc for a harness agent switches its
 * unsent key from `:acp:` to `:aa:`. The Composer must treat the non-`:acp:`
 * key as an ordinary Arc chat (showing ModelEffortPicker and ChatPoolChip so
 * the user can keep using the picker or switch back off Arc), and switching
 * back off Arc restores the `:acp:` key, HarnessPoolChip, and harness models.
 */
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice } from "@/monitors/hooks";
import { fixtureModel } from "@/test/helpers/models";

const mocks = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const gateway = {
    status: "connected",
    error: null,
    request: vi.fn(),
    on: (event: string, handler: (payload: unknown) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return () => listeners.get(event)?.delete(handler);
    },
    onStatus: () => () => {},
  };
  return {
    gateway,
    models: [] as ModelChoice[],
    sessionKey: "agent:coder-claude:acp:new-1",
    ctx: null as Record<string, unknown> | null,
    agentName: "coder-claude",
    /** The chat's own row, as session_index.get answers it. */
    row: undefined as { harness?: string } | undefined,
    messages: [] as unknown[],
    /** How far the row has been read (useSessionIndexRead). */
    read: { answered: 1, failed: false } as {
      answered: number;
      failed: boolean;
      failedRequest?: number;
      start?: { runOn: string | null; readsBefore: number };
    },
    /** The chat's first message has not been accepted yet (useChatComposer). */
    isDraft: true,
    readAgain: vi.fn(),
    ctxListeners: new Set<() => void>(),
  };
});

function setCtx(next: Record<string, unknown>) {
  mocks.ctx = next;
  for (const listener of mocks.ctxListeners) listener();
}

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(mocks.gateway) };
});
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
  useFeatures: () => null,
}));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [
    { id: "dina", name: "Dina", executionKind: "embedded" },
    {
      id: "coder-claude",
      name: "Coder Claude",
      executionKind: "acp",
      harness: { id: "claude", displayName: "Claude Code" },
    },
  ],
  useConnectedModels: () => ({
    models: mocks.models,
    allModels: mocks.models,
    providers: [{ provider: "openai", authMode: "oauth", connected: true, accountKind: "subscription" }],
    loading: false,
    error: null,
  }),
  useSingleModelLookup: (provider: string | null, id: string | null) => {
    if (!provider || !id) return { model: null, settled: true };
    const row = mocks.models.find((m) => m.provider === provider && m.id === id);
    return { model: row ?? null, settled: true };
  },
}));
vi.mock("@/contexts/ChatModelContext", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    mocks.ctxListeners.add(listener);
    return () => {
      mocks.ctxListeners.delete(listener);
    };
  };
  const read = () => mocks.ctx;
  return {
    useChatModelOptional: () => useSyncExternalStore(subscribe, read, read),
    useChatModel: () => mocks.ctx,
  };
});
vi.mock("@assistant-ui/store", () => {
  const composer = {
    addAttachment: vi.fn(),
    getState: () => ({ text: "", attachments: [] }),
    setText: () => {},
    reset: () => {},
  };
  return {
    useAui: () => ({ composer: () => composer, thread: () => ({}) }),
    useAuiState: (selector: (value: unknown) => unknown) =>
      selector({
        composer: { isEditing: true, isEmpty: true, text: "", attachments: [] },
        thread: { isRunning: false, messages: mocks.messages, capabilities: {} },
        attachment: undefined,
      }),
  };
});
vi.mock("@assistant-ui/react", () => ({
  ComposerPrimitive: {
    Root: ({ children, ...rest }: { children?: ReactNode }) => <form {...rest}>{children}</form>,
    Input: (props: Record<string, unknown>) => <textarea {...props} />,
    Attachments: () => null,
    Send: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Cancel: ({ children }: { children?: ReactNode }) => <>{children}</>,
  },
  AttachmentPrimitive: {
    Root: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Remove: ({ children }: { children?: ReactNode }) => <>{children}</>,
  },
  useComposerRuntime: () => null,
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/pools/ChatPoolChip", () => ({
  ChatPoolChip: () => <div data-testid="chat-pool-chip" />,
}));
vi.mock("@/components/pools/HarnessPoolChip", () => ({
  HarnessPoolChip: ({ harness, sessionKey }: { harness: string; sessionKey?: string | null }) => (
    <div data-testid="harness-pool-chip" data-harness={harness} data-chat={sessionKey ?? ""} />
  ),
}));
vi.mock("@/hooks/useAudioRecorder", () => ({
  useAudioRecorder: () => [
    { phase: "idle", streaming: false, elapsedMs: 0, level: 0 },
    { start: vi.fn(), stop: vi.fn(), cancel: vi.fn(), pause: vi.fn(), resume: vi.fn(), setInputDevice: vi.fn() },
  ],
}));
vi.mock("@/contexts/AudioRecordingContext", () => ({ useAudioRecording: () => ({ sendAudio: vi.fn() }) }));
vi.mock("@/contexts/VoiceSettingsContext", () => ({
  useVoiceSettings: () => ({
    settings: {
      autoSubmitEnabled: false,
      autoSubmitSensitivity: "balanced",
      continueListeningEnabled: false,
      recordingInputDeviceId: "",
    },
    update: vi.fn(),
  }),
}));
vi.mock("@/gateway/voiceGatewayApi", () => ({ useVoiceEnabled: () => false }));
vi.mock("@/hooks/useApiKeyExposureWarning", () => ({
  useApiKeyExposureWarning: () => ({ requestSend: (_text: string, send: () => void) => send(), warning: null }),
}));
vi.mock("@/hooks/useSpeakBackMode", () => ({
  useSpeakBackMode: () => ({ enabled: false, loading: false, updating: false, setEnabled: vi.fn() }),
}));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({
    queuedCount: 0,
    sessionKey: mocks.sessionKey,
    draftId: "agent:coder-claude:acp:new-1",
    agentName: mocks.agentName,
    isQueuePaused: false,
    queuedMessages: [],
    runOnBlocked: false,
    isDraft: mocks.isDraft,
  }),
  useChatUploadProgress: () => ({ active: false, label: "", value: 0, canCancel: false }),
  useChatIsCompacting: () => false,
  useChatRemoteReplyWaiting: () => null,
}));
vi.mock("@/gateway/sessionIndexReadCache", () => ({
  useSessionIndexEntry: () => mocks.row,
  useSessionIndexRead: () => ({ failedRequest: 0, start: null, ...mocks.read, readAgain: mocks.readAgain }),
}));
vi.mock("@/hooks/useStartAgentChat", () => ({ useStartAgentChat: () => vi.fn() }));
vi.mock("@/contexts/SidebarCollapseContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/contexts/SidebarCollapseContext")>();
  return {
    ...actual,
    useSidebarCollapse: () => ({ ...actual.SIDEBAR_COLLAPSE_DEFAULT_VALUE, overrideHidden: false }),
  };
});
const routingApi = vi.hoisted(() => ({ getTable: async () => ({}) }));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => routingApi }));
vi.mock("@/components/ModelInfoModal", () => ({ ModelInfoModal: () => null }));
vi.mock("@/components/chat/AudioRecorder", () => ({ AudioRecorder: () => null }));
vi.mock("@/components/chat/SlashCommandPalette", () => ({ SlashCommandPalette: () => null }));
vi.mock("@/components/chat/ContextUsageIndicator", () => ({
  ContextUsageGaugeIcon: () => null,
  ContextUsageIndicator: () => <div data-testid="context-gauge" />,
}));
vi.mock("@/components/assistant-ui/thread/queued-messages", () => ({
  QueuedMessagesPanel: () => null,
  useQueueComposerDraft: () => vi.fn(),
}));
vi.mock("@/components/chat/SpeakBackButton", () => ({ SpeakBackButton: () => null }));
vi.mock("@/components/chat/ApiKeyExposureWarning", () => ({ ApiKeyExposureWarningDialog: () => null }));
vi.mock("@/components/chat/ComposerActionTooltip", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/chat/ComposerActionTooltip")>()),
  ComposerActionTooltip: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) => children,
  DropdownMenuCheckboxItem: ({ children }: { children?: ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div role="menu">{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children?: ReactNode; onSelect?: () => void }) => (
    <button type="button" role="menuitem" onClick={onSelect}>{children}</button>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => children,
}));

import { Composer } from "@/components/assistant-ui/thread/composer";
import { SIDEBAR_SCOPE_CACHE } from "@/components/sidebar/recent-chats/session-rows";

let FLAGSHIP: ModelChoice;

function makeChatModel(runOn: string | null) {
  const ref = `${FLAGSHIP.provider}/${FLAGSHIP.id}`;
  return {
    activeModel: null,
    confirmedModel: null,
    effectiveModel: ref,
    routingModel: ref,
    defaultModel: ref,
    routedModel: ref,
    agentId: "coder-claude",
    poolId: "default",
    poolContext: { activePool: null, sessionPool: null, projectPoolPolicy: null },
    poolDraft: null,
    selectPool: async () => true,
    routeIsAutoPick: false,
    modelReady: true,
    activeEffort: null,
    activeEffortIsOverride: null,
    activeEffortSource: null,
    routeThinking: null,
    routedEffort: null,
    routedEntryEfforts: null,
    activeFast: null,
    pendingApply: false,
    revertQueuedModel: vi.fn(),
    cancelQueuedModelChange: () => false,
    applyError: null,
    modelRefusal: null,
    dismissModelRefusal: vi.fn(),
    routeDecision: null,
    temporaryFallback: null,
    repinNotice: null,
    dismissRepinNotice: vi.fn(),
    modelFallback: null,
    accountBilling: [],
    selectModel: vi.fn(),
    autoModel: false,
    selectAuto: vi.fn(),
    runOn,
    selectRunOn: vi.fn(),
    isChatStarted: () => false,
    selectEffort: vi.fn(),
    selectFast: vi.fn(),
    awaitPendingSessionSettings: async () => true,
    applyQueuedSessionSettings: vi.fn(),
    restoreModel: vi.fn(),
    restorePinActor: vi.fn(),
    pinActor: null,
    restoreChatChoice: vi.fn(),
    sessionChosenBy: null,
    routedChosenBy: null,
    isModelPickPending: () => false,
    restoreSettings: vi.fn(),
    restoreFallback: vi.fn(),
    restoreRouteDecision: vi.fn(),
    restoreTemporaryFallback: vi.fn(),
    restoreRepinNotice: vi.fn(),
    restoreAccountBilling: vi.fn(),
    notifyRunState: vi.fn(),
    peekPendingSessionSettings: () => (runOn ? { runOn } : {}),
    consumePendingSessionSettings: () => (runOn ? { runOn } : {}),
    confirmQueuedSettings: vi.fn(),
    applyPendingSessionSettings: async () => null,
    confirmPendingSessionSettings: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  FLAGSHIP = { ...fixtureModel("api-flagship"), connected: true } as ModelChoice;
  mocks.models = [FLAGSHIP];
  mocks.sessionKey = "agent:coder-claude:acp:new-1";
  mocks.agentName = "coder-claude";
  mocks.row = undefined;
  mocks.messages = [];
  mocks.read = { answered: 1, failed: false };
  mocks.isDraft = true;
  mocks.gateway.request.mockImplementation(async (method: string) => {
    if (method === "agent.harness.models") {
      return {
        ok: true,
        payload: {
          agentId: "coder-claude",
          harness: "claude",
          models: [`${FLAGSHIP.provider}/${FLAGSHIP.id}`],
          agentDefault: `${FLAGSHIP.provider}/${FLAGSHIP.id}`,
          source: "arc",
        },
      };
    }
    return { ok: true, payload: {} };
  });
  setCtx(makeChatModel(null));
});

afterEach(() => {
  cleanup();
});

describe("Composer with a harness agent picking Run on Arc", () => {
  it("keeps ModelEffortPicker and ChatPoolChip visible on :aa: when Arc is picked, and restores HarnessPoolChip and harness models when switching back", async () => {
    const { rerender, queryByTestId } = render(
      <MemoryRouter>
        <Composer keyboardOpen={false} />
      </MemoryRouter>,
    );

    // Starts on :acp: -> harness picker + HarnessPoolChip shown.
    await waitFor(() => expect(queryByTestId("harness-pool-chip")).not.toBeNull());
    expect(document.querySelector("[data-composer-model-trigger]")).not.toBeNull();

    // Picking Arc switches the unsent key from :acp: to :aa: -> Composer must show normal ModelEffortPicker + ChatPoolChip (NOT hide them).
    mocks.sessionKey = "agent:coder-claude:aa:new-1";
    await act(async () => {
      setCtx(makeChatModel("arc"));
      rerender(
        <MemoryRouter>
          <Composer keyboardOpen={false} />
        </MemoryRouter>,
      );
    });

    await waitFor(() => expect(queryByTestId("chat-pool-chip")).not.toBeNull());
    expect(queryByTestId("harness-pool-chip")).toBeNull();
    const trigger = document.querySelector<HTMLButtonElement>("[data-composer-model-trigger]");
    expect(trigger).not.toBeNull();
    expect(trigger?.querySelector("[data-composer-run-on-label]")?.textContent).toBe("Arc");

    // Switching back off Arc restores :acp: -> HarnessPoolChip and harness models return.
    mocks.sessionKey = "agent:coder-claude:acp:new-1";
    await act(async () => {
      setCtx(makeChatModel(null));
      rerender(
        <MemoryRouter>
          <Composer keyboardOpen={false} />
        </MemoryRouter>,
      );
    });

    await waitFor(() => expect(queryByTestId("harness-pool-chip")).not.toBeNull());
    expect(queryByTestId("chat-pool-chip")).toBeNull();
    expect(document.querySelector("[data-composer-model-trigger]")).not.toBeNull();
  });

  it("still reads the harness's models while Arc is picked, so the picker can go back to the usual place", async () => {
    mocks.sessionKey = "agent:coder-claude:aa:new-1";
    setCtx(makeChatModel("arc"));
    render(
      <MemoryRouter>
        <Composer keyboardOpen={false} />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(mocks.gateway.request).toHaveBeenCalledWith("agent.harness.models", {
        sessionKey: "agent:coder-claude:acp:new-1",
      }),
    );
  });

  it("knows it is a harness agent's chat when that read fails, and reads again as the picker opens", async () => {
    mocks.sessionKey = "agent:coder-claude:aa:new-1";
    mocks.gateway.request.mockImplementation(async (method: string) => {
      if (method === "agent.harness.models") return { ok: false };
      const harnesses = ["arc", "claude", "codex"].map((harness) => ({ harness, eligible: true }));
      return { ok: true, payload: method === "routing.eligibleHarnesses" ? { harnesses } : {} };
    });
    setCtx(makeChatModel("arc"));
    render(
      <MemoryRouter>
        <Composer keyboardOpen={false} />
      </MemoryRouter>,
    );
    const reads = () => mocks.gateway.request.mock.calls.filter(([method]) => method === "agent.harness.models").length;
    await waitFor(() => expect(reads()).toBe(1));
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-composer-model-trigger]")!.click();
    });
    await waitFor(() => expect(reads()).toBe(2));
    // The usual place is the agent's own harness, not Arc.
    const press = async (selector: string) => {
      const button = await waitFor(() => {
        const found = document.querySelector<HTMLButtonElement>(selector);
        expect(found).not.toBeNull();
        return found!;
      });
      await act(async () => button.click());
    };
    await press("[data-run-on-toggle]");
    await press('[data-run-on-option="auto"]');
    expect(document.querySelector("[data-run-on-section]")?.textContent).toContain("usual place (Claude Code)");
  });
});

describe("Composer of a started chat", () => {
  /** Opens the model window of a started chat whose recorded target is Claude Code. */
  async function openModelWindow() {
    const chatKey = mocks.sessionKey;
    const answer = mocks.gateway.request.getMockImplementation()!;
    mocks.gateway.request.mockImplementation(async (method: string, params?: unknown) =>
      method === "sessions.list"
        ? {
            ok: true,
            payload: {
              sessions: [{ key: chatKey, sessionTarget: { kind: "harness", harness: "claude", place: "gateway" } }],
            },
          }
        : answer(method, params),
    );
    mocks.isDraft = false;
    setCtx({ ...makeChatModel(null), agentId: chatKey.split(":")[1], isChatStarted: () => true });
    render(
      <MemoryRouter>
        <Composer keyboardOpen={false} started />
      </MemoryRouter>,
    );
    const trigger = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>("[data-composer-model-trigger]");
      expect(button).not.toBeNull();
      return button!;
    });
    await act(async () => {
      fireEvent.click(trigger);
    });
    await waitFor(() => expect(document.querySelector("[data-model-picker-panel]")).not.toBeNull());
  }

  it.each([
    ["a harness key", "agent:coder-claude:acp:new-1", undefined],
    ["an ordinary agent's key and a harness on its own record", "agent:dina:aa:new-1", { harness: "claude" }],
  ])("says where a chat with %s runs", async (_name, sessionKey, row) => {
    mocks.sessionKey = sessionKey;
    mocks.agentName = sessionKey.split(":")[1];
    mocks.row = row;
    await openModelWindow();
    await waitFor(() =>
      expect(document.querySelector("[data-running-on-section]")).toHaveTextContent(
        "Running on Claude Code · this installation",
      ),
    );
    expect(document.querySelector("[data-running-on-new-chat]")).not.toBeNull();
  });

  it("asks nothing more for an ordinary Arc chat", async () => {
    mocks.sessionKey = "agent:coder-claude:aa:new-1";
    mocks.row = {};
    await openModelWindow();
    await act(async () => {});
    expect(document.querySelector("[data-running-on-section]")).toBeNull();
    expect(mocks.gateway.request.mock.calls.filter(([method]) => method === "sessions.list")).toHaveLength(0);
  });
});

describe("Composer in an ordinary agent's chat", () => {
  const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;
  const box = () => (
    <MemoryRouter>
      <Composer keyboardOpen={false} />
    </MemoryRouter>
  );
  const reply = { id: "a1", role: "assistant", metadata: { custom: { provider: "antigravity", model: "gemini-4-neon" } } };
  const started = { isChatStarted: () => true, accountBilling: [] };
  /** The chat was opened, or its first message was accepted: no draft any more. */
  const setStarted = () => {
    mocks.isDraft = false;
    setCtx({ ...makeChatModel(null), ...started });
  };
  const listRow = (row: Record<string, unknown>) =>
    SIDEBAR_SCOPE_CACHE.set("t", {
      sessions: [{ key: mocks.sessionKey, ...row }], pinned: [], hasMore: false, nextCursor: null, folderStats: {}, folderPages: {},
    } as never);
  afterEach(() => SIDEBAR_SCOPE_CACHE.clear());
  const asked = () => mocks.gateway.request.mock.calls.filter(([method]) => method === "agent.harness.models").length;

  beforeEach(() => {
    mocks.sessionKey = "agent:dina:aa:one";
    mocks.agentName = "dina";
    mocks.gateway.request.mockImplementation(async (method: string) =>
      method === "agent.harness.models"
        ? {
            ok: true,
            payload: {
              agentId: "dina",
              harness: "antigravity",
              models: ["antigravity/gemini-4-neon"],
              source: "harness",
              running: `${FLAGSHIP.provider}/${FLAGSHIP.id}`,
            },
          }
        : { ok: true, payload: {} },
    );
  });

  it("names the harness and the model that answered, with nothing of Arc's, when its record names a harness", async () => {
    mocks.row = { harness: "antigravity" };
    mocks.messages = [reply];
    setStarted();
    const { queryByTestId } = render(box());
    await waitFor(() => expect(queryByTestId("harness-pool-chip")?.getAttribute("data-harness")).toBe("antigravity"));
    expect(text("[data-composer-run-on-label]")).toBe("Antigravity");
    expect(text("[data-composer-model-label]")).toBe("Gemini 4 Neon");
    expect(document.querySelector("[data-composer-model-billing]")).toBeNull();
    expect(queryByTestId("chat-pool-chip")).toBeNull();
    expect(queryByTestId("context-gauge")).toBeNull();
    expect(asked()).toBeGreaterThan(0);
  });

  it("never falls back to Arc between the start on a harness and the read of its record", async () => {
    setCtx(makeChatModel("antigravity"));
    const { rerender, queryByTestId } = render(box());
    expect(queryByTestId("harness-pool-chip")).toBeNull();

    // The first message took the pick with it, and the record isn't read yet.
    await act(async () => {
      mocks.read = { answered: 1, failed: false, start: { runOn: "antigravity", readsBefore: 1 } };
      setStarted();
      rerender(box());
    });
    expect(text("[data-composer-run-on-label]")).toBe("Antigravity");
    expect(document.querySelector("[data-composer-model-label]")).toBeNull();
    expect(queryByTestId("chat-pool-chip")).toBeNull();
    expect(queryByTestId("context-gauge")).toBeNull();
  });

  it("follows the record, not the pick, once it is read after the start", async () => {
    mocks.read = { answered: 1, failed: false, start: { runOn: "antigravity", readsBefore: 1 } };
    setStarted();
    const { rerender, queryByTestId } = render(box());
    expect(text("[data-composer-run-on-label]")).toBe("Antigravity");

    // The pick was refused and the chat ran on Arc.
    mocks.read = { answered: 2, failed: false, start: { runOn: "antigravity", readsBefore: 1 } };
    mocks.row = {};
    rerender(box());
    await waitFor(() => expect(queryByTestId("chat-pool-chip")).not.toBeNull());
    expect(document.querySelector("[data-composer-run-on-label]")).toBeNull();
    expect(queryByTestId("harness-pool-chip")).toBeNull();
  });

  it("holds the controls' room, names nothing and still takes a message until its row is read", async () => {
    mocks.read = { answered: 0, failed: false };
    setStarted();
    const { rerender, queryByTestId } = render(box());
    const pending = document.querySelector("[data-composer-place-pending]");
    expect(pending).toHaveClass("h-7", "flex-1");
    expect(pending?.textContent).toBe("");
    expect(document.querySelector("[data-composer-model-trigger]")).toBeNull();
    expect(queryByTestId("chat-pool-chip")).toBeNull();
    expect(queryByTestId("context-gauge")).toBeNull();
    expect(document.querySelector("textarea")).toBeEnabled();

    mocks.read = { answered: 1, failed: false };
    rerender(box());
    await waitFor(() => expect(queryByTestId("chat-pool-chip")).not.toBeNull());
    expect(document.querySelector("[data-composer-place-pending]")).toBeNull();
  });

  it("says it couldn't read the model when its row can't be read, and tries again on a click", () => {
    mocks.read = { answered: 0, failed: true, failedRequest: 1 };
    setStarted();
    const { queryByTestId } = render(box());
    const button = document.querySelector<HTMLButtonElement>("[data-composer-place-failed]");
    expect(button?.textContent).toBe("Couldn't read the model. Try again");
    expect(queryByTestId("chat-pool-chip")).toBeNull();
    button!.click();
    expect(mocks.readAgain).toHaveBeenCalledTimes(1);
  });

  it("keeps its controls through the first message, and changes once when a rule sent it to a harness", async () => {
    setCtx(makeChatModel(null));
    const { rerender, queryByTestId } = render(box());
    await waitFor(() => expect(queryByTestId("chat-pool-chip")).not.toBeNull());

    const start = { runOn: null, readsBefore: 1 };
    await act(async () => {
      mocks.read = { answered: 1, failed: false, start };
      setStarted();
      rerender(box());
    });
    expect(queryByTestId("chat-pool-chip")).not.toBeNull();
    expect(text("[data-composer-model-label]")).toBe(FLAGSHIP.name);
    expect(document.querySelector("[data-composer-place-pending]")).toBeNull();

    mocks.read = { answered: 2, failed: false, start };
    mocks.row = { harness: "antigravity" };
    rerender(box());
    await waitFor(() => expect(text("[data-composer-run-on-label]")).toBe("Antigravity"));
    expect(queryByTestId("chat-pool-chip")).toBeNull();
  });

  it("keeps an Arc chat's controls before, during and after the read its start asks for", async () => {
    setCtx(makeChatModel(null));
    const { rerender, queryByTestId } = render(box());
    const chip = await waitFor(() => {
      expect(queryByTestId("chat-pool-chip")).not.toBeNull();
      return queryByTestId("chat-pool-chip");
    });
    const start = { runOn: null, readsBefore: 1 };
    await act(async () => {
      mocks.read = { answered: 1, failed: false, start };
      setStarted();
      rerender(box());
    });
    expect(queryByTestId("chat-pool-chip")).toBe(chip);
    mocks.read = { answered: 2, failed: false, start };
    mocks.row = {};
    rerender(box());
    expect(queryByTestId("chat-pool-chip")).toBe(chip);
  });

  it("names nothing of Arc's while a failed read after the start is tried again", async () => {
    // One read failed before the start: that says nothing about the chat.
    const start = { runOn: null, readsBefore: 1 };
    mocks.read = { answered: 0, failed: true, failedRequest: 1, start };
    setStarted();
    const { rerender, queryByTestId } = render(box());
    await waitFor(() => expect(queryByTestId("chat-pool-chip")).not.toBeNull());

    mocks.read = { answered: 0, failed: true, failedRequest: 2, start };
    rerender(box());
    expect(queryByTestId("chat-pool-chip")).toBeNull();
    expect(document.querySelector("[data-composer-place-failed]")).not.toBeNull();

    // Trying again clears the failure, not what it said about the draft.
    mocks.read = { answered: 0, failed: false, failedRequest: 2, start };
    rerender(box());
    expect(document.querySelector("[data-composer-place-pending]")).not.toBeNull();
    expect(document.querySelector("[data-composer-model-label]")).toBeNull();
    expect(queryByTestId("chat-pool-chip")).toBeNull();

    mocks.read = { answered: 3, failed: false, failedRequest: 2, start };
    mocks.row = { harness: "antigravity" };
    rerender(box());
    await waitFor(() => expect(text("[data-composer-run-on-label]")).toBe("Antigravity"));
    expect(queryByTestId("chat-pool-chip")).toBeNull();
  });

  it("doesn't wait when the chat list already has its row, or when it was sent to Arc", () => {
    mocks.read = { answered: 0, failed: false };
    listRow({});
    setStarted();
    const first = render(box());
    expect(first.queryByTestId("chat-pool-chip")).not.toBeNull();
    first.unmount();
    SIDEBAR_SCOPE_CACHE.clear();

    mocks.read = { answered: 0, failed: false, start: { runOn: "arc", readsBefore: 0 } };
    expect(render(box()).queryByTestId("chat-pool-chip")).not.toBeNull();
  });

  it("tells the pool chip which chat it is when only the chat list names the harness yet", async () => {
    mocks.read = { answered: 0, failed: false };
    listRow({ harness: "antigravity" });
    setStarted();
    const { queryByTestId } = render(box());
    await waitFor(() => expect(queryByTestId("harness-pool-chip")).not.toBeNull());
    expect(queryByTestId("harness-pool-chip")?.getAttribute("data-chat")).toBe(mocks.sessionKey);
  });

  it("never takes a chat on a harness's key for one on Arc, and names its harness once known", async () => {
    mocks.sessionKey = "agent:dina:acp:one";
    mocks.read = { answered: 0, failed: false };
    setStarted();
    const { rerender, queryByTestId } = render(box());
    expect(document.querySelector("[data-composer-place-pending]")).not.toBeNull();
    expect(queryByTestId("chat-pool-chip")).toBeNull();

    mocks.read = { answered: 0, failed: true, failedRequest: 1 };
    rerender(box());
    expect(document.querySelector("[data-composer-place-failed]")).not.toBeNull();
    expect(queryByTestId("chat-pool-chip")).toBeNull();

    mocks.read = { answered: 2, failed: false, failedRequest: 1 };
    mocks.row = { harness: "antigravity" };
    rerender(box());
    await waitFor(() => expect(text("[data-composer-run-on-label]")).toBe("Antigravity"));
    expect(queryByTestId("chat-pool-chip")).toBeNull();
  });

  it("is unchanged on Arc itself, and shows its controls at once when its row is known", async () => {
    mocks.row = {};
    setStarted();
    const { queryByTestId } = render(box());
    await waitFor(() => expect(queryByTestId("chat-pool-chip")).not.toBeNull());
    expect(text("[data-composer-model-label]")).toBe(FLAGSHIP.name);
    expect(document.querySelector("[data-composer-run-on-label]")).toBeNull();
    expect(queryByTestId("harness-pool-chip")).toBeNull();
    expect(queryByTestId("context-gauge")).not.toBeNull();
    expect(asked()).toBe(0);
  });
});

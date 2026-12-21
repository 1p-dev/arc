/** @vitest-environment jsdom */

/**
 * Re-review must-fix #1: picking Run on = Arc for a harness agent switches its
 * unsent key from `:acp:` to `:aa:`. The Composer must treat the non-`:acp:`
 * key as an ordinary Arc chat (showing ModelEffortPicker and ChatPoolChip so
 * the user can keep using the picker or switch back off Arc), and switching
 * back off Arc restores the `:acp:` key, HarnessPoolChip, and harness models.
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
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
}));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [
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
        thread: { isRunning: false, messages: [], capabilities: {} },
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
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/pools/ChatPoolChip", () => ({
  ChatPoolChip: () => <div data-testid="chat-pool-chip" />,
}));
vi.mock("@/components/pools/HarnessPoolChip", () => ({
  HarnessPoolChip: ({ harness }: { harness: string }) => (
    <div data-testid="harness-pool-chip" data-harness={harness} />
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
    agentName: "coder-claude",
    isQueuePaused: false,
    queuedMessages: [],
    runOnBlocked: false,
  }),
  useChatUploadProgress: () => ({ active: false, label: "", value: 0, canCancel: false }),
  useChatIsCompacting: () => false,
  useChatRemoteReplyWaiting: () => null,
}));
vi.mock("@/gateway/sessionIndexReadCache", () => ({ useSessionIndexEntry: () => undefined }));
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
  ContextUsageIndicator: () => null,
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
    applyPendingSessionSettings: async () => null,
    confirmPendingSessionSettings: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  FLAGSHIP = { ...fixtureModel("api-flagship"), connected: true } as ModelChoice;
  mocks.models = [FLAGSHIP];
  mocks.sessionKey = "agent:coder-claude:acp:new-1";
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
});

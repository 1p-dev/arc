/** @vitest-environment jsdom */

/**
 * A pick in the open model picker never hides the composer's model controls.
 *
 * The composer runs its own `useModelEffortState` beside the picker's: it
 * gates `ComposerModelControlsReveal` (the trigger and the context gauge) on
 * that instance's `ready`. The picked row used to live in the picker's
 * instance only, so for the new model's `models.get` round trip the
 * composer's instance went not-ready and the wrapper went hidden, aria-hidden
 * and inert under the open panel (one commit locally, a full round trip and a
 * 200ms fade back on a remote instance), and the trigger read the id's
 * spelling ("GPT 6 Luna") instead of the row's name ("GPT-6 Luna").
 *
 * The harness is the one `composer-blur-keeps-draft.test.tsx` uses: the real
 * Composer with its neighbours stubbed, but here the real picker, the real
 * reveal wrapper and the real hook, with a chat-model context that moves to
 * the pick and a `models.get` that has not answered for it.
 */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice } from "@/monitors/hooks";
import { fixtureModel } from "@/test/helpers/models";

const mocks = vi.hoisted(() => ({
  models: [] as unknown[],
  /** Refs whose models.get has not answered yet. */
  unsettled: new Set<string>(),
  ctx: null as Record<string, unknown> | null,
  ctxListeners: new Set<() => void>(),
}));

function setCtx(next: Record<string, unknown>) {
  mocks.ctx = next;
  for (const listener of mocks.ctxListeners) listener();
}

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [],
  useConnectedModels: () => ({ models: mocks.models, providers: [], loading: false, error: null }),
  useSingleModelLookup: (provider: string | null, id: string | null) => {
    if (!provider || !id) return { model: null, settled: true };
    if (mocks.unsettled.has(`${provider}/${id}`)) return { model: null, settled: false };
    const row = (mocks.models as ModelChoice[]).find((m) => m.provider === provider && m.id === id);
    return { model: row ?? null, settled: true };
  },
}));

// The chat's model context as a store the test moves, so a pick re-renders
// every reader of it in one commit, as the real provider does.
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
  useComposerRuntime: () => null,
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
// The account pool chip beside the model picker has its own tests; this one is about the model controls' reveal.
vi.mock("@/components/pools/ChatPoolChip", () => ({ ChatPoolChip: () => null }));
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
vi.mock("@/gateway/voiceGatewayApi", () => ({ useVoiceEnabled: () => true }));
vi.mock("@/hooks/useApiKeyExposureWarning", () => ({
  useApiKeyExposureWarning: () => ({ requestSend: (_text: string, send: () => void) => send(), warning: null }),
}));
vi.mock("@/hooks/useSpeakBackMode", () => ({
  useSpeakBackMode: () => ({ enabled: false, loading: false, updating: false, setEnabled: vi.fn() }),
}));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({
    queuedCount: 0,
    sessionKey: undefined,
    draftId: "draft-model-pick",
    agentName: "planner",
    isQueuePaused: false,
    queuedMessages: [],
  }),
  useChatUploadProgress: () => ({ active: false, label: "", value: 0, canCancel: false }),
  useChatIsCompacting: () => false,
  useChatRemoteReplyWaiting: () => null,
}));
vi.mock("@/gateway/sessionIndexReadCache", () => ({
  useSessionIndexEntry: () => undefined,
  useSessionIndexRead: () => ({ answered: 1, failed: false, failedRequest: 0, start: null, readAgain: () => {} }),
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
  ComposerActionTooltip: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => children,
  DropdownMenuCheckboxItem: ({ children }: { children: ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button type="button" role="menuitem" onClick={onSelect}>{children}</button>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => children,
}));

import { Composer } from "@/components/assistant-ui/thread/composer";
import { displayModelName } from "@/components/modelProviders";

const ref = (m: ModelChoice) => `${m.provider}/${m.id}`;

let FLAGSHIP: ModelChoice;
/** Named apart from its id's spelling, as "GPT-6 Luna" is from gpt-6-luna. */
let PICKED: ModelChoice;

function chatModel(effective: string, pinned: string | null) {
  return {
    activeModel: pinned,
    confirmedModel: null,
    effectiveModel: effective,
    routingModel: ref(FLAGSHIP),
    defaultModel: ref(FLAGSHIP),
    routedModel: ref(FLAGSHIP),
    modelReady: true,
    activeEffort: null,
    activeEffortIsOverride: null,
    activeEffortSource: null,
    routeThinking: null,
    routedEffort: null,
    routedEntryEfforts: null,
    activeFast: null,
    pendingApply: false,
    modelFallback: null,
    // The real context moves the chat to the pick at once (optimistic); the
    // new model's own row is still on its way.
    selectModel: vi.fn((model: string | null) => setCtx(chatModel(model ?? ref(FLAGSHIP), model))),
    selectEffort: vi.fn(),
    selectFast: vi.fn(),
    cancelQueuedModelChange: vi.fn(() => false),
    revertQueuedModel: vi.fn(),
  };
}

beforeEach(() => {
  FLAGSHIP = { ...fixtureModel("api-flagship"), connected: true } as ModelChoice;
  PICKED = {
    ...fixtureModel("api-mini"),
    name: "Mini-1 Row",
    connected: true,
    effort: { levels: ["off", "high"], native: "high", default: "high" },
  } as ModelChoice;
  mocks.models = [FLAGSHIP, PICKED];
  mocks.unsettled = new Set([ref(PICKED)]);
  setCtx(chatModel(ref(FLAGSHIP), null));
});

afterEach(() => {
  cleanup();
});

const controls = () => document.querySelector<HTMLElement>("[data-composer-model-controls]")!;
const trigger = () => document.querySelector<HTMLButtonElement>("[data-composer-model-trigger]")!;

describe("a pick in the open picker, inside the real composer", () => {
  it("keeps the controls revealed and names the picked row while its lookup is out", async () => {
    render(
      <MemoryRouter>
        <Composer started keyboardOpen={false} />
      </MemoryRouter>,
    );
    expect(controls()).toHaveAttribute("data-ready", "true");

    await act(async () => {
      fireEvent.click(trigger());
    });
    await screen.findByRole("dialog", { name: "Choose a model" });

    // Every value the wrapper's gate takes from here on, not only the last.
    const watch = new MutationObserver(() => {});
    watch.observe(controls(), { attributes: true, attributeOldValue: true, attributeFilter: ["data-ready", "inert"] });

    const pick = document
      .querySelector<HTMLElement>(`[data-model-row="${ref(PICKED)}"]`)!
      .querySelector<HTMLButtonElement>("[data-picker-item]")!;
    fireEvent.click(pick);
    fireEvent.click(document.querySelector<HTMLButtonElement>("[data-model-use]")!);

    const changes = watch.takeRecords();
    watch.disconnect();
    expect(changes.filter((c) => c.attributeName === "inert")).toEqual([]);
    expect(changes.some((c) => c.attributeName === "data-ready" && c.oldValue === "false")).toBe(false);

    // The chat is on the pick and models.get has not answered for it.
    expect(mocks.ctx?.effectiveModel).toBe(ref(PICKED));
    expect(controls()).toHaveAttribute("data-ready", "true");
    expect(controls()).toHaveAttribute("aria-hidden", "false");
    expect(controls()).not.toHaveAttribute("inert");
    expect(trigger()).toHaveAttribute("aria-busy", "false");
    expect(trigger().querySelector("[data-composer-model-label]")).toHaveTextContent("Mini-1 Row");
    expect(displayModelName({ id: PICKED.id, provider: PICKED.provider })).not.toBe("Mini-1 Row");
    // Use closed the modal. Opened again, the row's effort stands in too:
    // the switch shape, not "no settings".
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => {
      fireEvent.click(trigger());
    });
    await screen.findByRole("dialog", { name: "Choose a model" });
    expect(document.querySelector("[data-effort-shape]")).toHaveAttribute("data-effort-shape", "switch");
  });
});

describe("the trigger's room in the real composer (B63)", () => {
  it("is the model controls' wrapper, the one size container between the trigger and the controls row", () => {
    setCtx({ ...chatModel(ref(PICKED), ref(PICKED)) });
    mocks.unsettled = new Set();
    render(
      <MemoryRouter>
        <Composer started keyboardOpen={false} />
      </MemoryRouter>,
    );
    const row = document.querySelector<HTMLElement>("[data-composer-controls]")!;
    expect(row).toContainElement(trigger());
    // Every box from the trigger up to the row: only the wrapper is a
    // container, so the trigger's "narrow" is the room the row leaves it
    // beside the avatar, not some inner box sized by the trigger itself.
    const containers: HTMLElement[] = [];
    for (let el = trigger().parentElement; el && el !== row; el = el.parentElement) {
      if (/\[container-type:/.test(el.className)) containers.push(el);
    }
    expect(containers).toEqual([controls()]);
    expect(controls()).toHaveClass("flex-1", "[container-name:model-picker-room]");
    expect(row.className).not.toMatch(/\[container-type:/);
    // The trigger reads the model, and its effort word is there for the
    // handoff and the accessible name in any room.
    expect(trigger().querySelector("[data-composer-effort-label]")).toHaveTextContent("High");
    // (The spans are flex items, so jsdom and Chrome both read "Row , High".)
    // The chat is pinned, so the chip closes the name with what chose the
    // model: the operator's own pick, since the pin is this tab's.
    expect(trigger()).toHaveAccessibleName(/^Model and effort: Mini-1 Row\s*, High\s*, Your pick$/);
  });
});

/** @vitest-environment jsdom */

/**
 * Nothing routable can serve (routable model lists plan, phase 1): the model
 * control reads "Select a model", and the composer refuses a send until the
 * person picks one. The draft stays where it was, and the picker is asked to
 * open straight to the choice. A pick pins the model for the chat, after which
 * the same Enter sends.
 *
 * The harness is composer-blur-keeps-draft.test.tsx's: the real Composer, its
 * neighbours stubbed, and the queue hook as the send spy.
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { SELECT_MODEL_EVENT } from "@/lib/selectModelEvent";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  needsSelection: true,
  agentName: "planner" as string | undefined,
  roster: [] as Array<Record<string, unknown>>,
  queueDraft: (() => undefined) as () => void,
  isRunning: false,
  setText: (() => undefined) as (text: string) => void,
  reset: (() => undefined) as () => void,
}));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => state.roster,
}));

vi.mock("@assistant-ui/store", () => {
  const composer = {
    addAttachment: vi.fn(),
    getState: () => ({ text: "Is this part of the", attachments: [] }),
    setText: (text: string) => state.setText(text),
    reset: () => state.reset(),
  };
  return {
    useAui: () => ({ composer: () => composer, thread: () => ({}) }),
    useAuiState: (selector: (value: unknown) => unknown) =>
      selector({
        composer: { isEditing: true, isEmpty: false, text: "Is this part of the", attachments: [] },
        thread: { isRunning: state.isRunning, messages: [], capabilities: {} },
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

vi.mock("@/hooks/useAudioRecorder", () => ({
  useAudioRecorder: () => [
    { phase: "idle", streaming: false, elapsedMs: 0, level: 0 },
    {
      start: vi.fn(),
      stop: vi.fn(),
      cancel: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      setInputDevice: vi.fn(),
    },
  ],
}));

vi.mock("@/contexts/AudioRecordingContext", () => ({
  useAudioRecording: () => ({ sendAudio: vi.fn() }),
}));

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
    draftId: "draft-a2a",
    agentName: state.agentName,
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
vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => undefined,
  useChatModel: () => ({ revertQueuedModel: vi.fn() }),
}));
vi.mock("@/hooks/useModelEffortState", () => ({
  useModelEffortState: () => ({
    needsSelection: state.needsSelection,
    effectiveModel: null,
    current: null,
    ready: true,
  }),
}));
vi.mock("@/hooks/useStartAgentChat", () => ({ useStartAgentChat: () => vi.fn() }));
vi.mock("@/contexts/SidebarCollapseContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/contexts/SidebarCollapseContext")>();
  return {
    ...actual,
    useSidebarCollapse: () => ({ ...actual.SIDEBAR_COLLAPSE_DEFAULT_VALUE, overrideHidden: false }),
  };
});

vi.mock("@/components/chat/AudioRecorder", () => ({ AudioRecorder: () => null }));
vi.mock("@/components/chat/model-picker/ModelEffortPicker", () => ({ ModelEffortPicker: () => null }));
vi.mock("@/components/chat/SlashCommandPalette", () => ({ SlashCommandPalette: () => null }));
vi.mock("@/components/chat/ContextUsageIndicator", () => ({
  ContextUsageGaugeIcon: () => null,
  ContextUsageIndicator: () => null,
}));
vi.mock("@/components/assistant-ui/thread/queued-messages", () => ({
  QueuedMessagesPanel: () => null,
  useQueueComposerDraft: () => state.queueDraft,
}));
vi.mock("@/components/chat/SpeakBackButton", () => ({ SpeakBackButton: () => null }));
vi.mock("@/components/chat/ApiKeyExposureWarning", () => ({
  ApiKeyExposureWarningDialog: () => null,
}));
vi.mock("@/components/chat/ComposerActionTooltip", () => ({
  ComposerActionTooltip: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/chat/ComposerModelControlsReveal", () => ({
  ComposerModelControlsReveal: ({ children }: { children: ReactNode }) => <div>{children}</div>,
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

type Pointers = { primary: "coarse" | "fine"; anyFine: boolean };

function pointers({ primary, anyFine }: Pointers) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query === `(pointer: ${primary})`
        || (query === "(any-pointer: fine)" && anyFine)
        || (query === "(any-pointer: coarse)" && primary === "coarse"),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  );
}

let send: ReturnType<typeof vi.fn>;
let setText: ReturnType<typeof vi.fn>;
let reset: ReturnType<typeof vi.fn>;

beforeEach(() => {
  send = vi.fn();
  setText = vi.fn();
  reset = vi.fn();
  state.queueDraft = send;
  state.setText = setText;
  state.reset = reset;
  state.isRunning = false;
  state.roster = [];
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const DRAFT = "Summarise the open pull requests";

function typeADraft(props: { hideModelControls?: boolean } = {}): HTMLTextAreaElement {
  render(<Composer started keyboardOpen={false} {...props} />);
  const input = document.querySelector<HTMLTextAreaElement>("form textarea");
  expect(input).not.toBeNull();
  input!.focus();
  fireEvent.change(input!, { target: { value: DRAFT } });
  setText.mockClear();
  reset.mockClear();
  return input!;
}

describe("a chat with no model to run on", () => {
  it("refuses the send, keeps the draft and asks the picker to open", () => {
    state.needsSelection = true;
    state.isRunning = true;
    const asked = vi.fn();
    window.addEventListener(SELECT_MODEL_EVENT, asked);
    const input = typeADraft();
    fireEvent.keyDown(input, { key: "Enter" });
    window.removeEventListener(SELECT_MODEL_EVENT, asked);
    expect(send).not.toHaveBeenCalled();
    expect(asked).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
    expect(input.value).toBe(DRAFT);
  });

  it("sends once a model is picked", () => {
    state.needsSelection = false;
    state.isRunning = true;
    const input = typeADraft();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("still sends when model controls are hidden (e.g. an Inbox entry)", () => {
    state.needsSelection = true;
    const asked = vi.fn();
    window.addEventListener(SELECT_MODEL_EVENT, asked);
    const input = typeADraft({ hideModelControls: true });
    fireEvent.submit(input.closest("form")!);
    window.removeEventListener(SELECT_MODEL_EVENT, asked);
    expect(send).toHaveBeenCalledTimes(1);
    expect(asked).not.toHaveBeenCalled();
  });
});

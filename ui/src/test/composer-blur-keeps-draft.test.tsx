/** @vitest-environment jsdom */

/**
 * A typed draft is sent only by Enter or the send button (#756).
 *
 * The composer sends the draft when its input loses focus on a device with an
 * on-screen keyboard: that is the iOS keyboard-dismiss gesture. On 0.3.246 a
 * customer's desktop, which has a mouse and a keyboard, sent every half-typed
 * message the moment he clicked away to select text to copy, so each draft
 * went out cut off at the same word. The device test read only the PRIMARY
 * pointer, which a touchscreen or convertible laptop can report as a finger
 * while a mouse is attached. A blur caused by the whole page losing focus
 * (switching app or tab) is not a keyboard dismissal either.
 *
 * The harness is the one `a2a-composer-external-audience.test.tsx` uses: the
 * real Composer, its neighbours stubbed, and the queue hook as the send spy.
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  agentName: "planner" as string | undefined,
  roster: [] as Array<Record<string, unknown>>,
  queueDraft: (() => undefined) as () => void,
}));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => state.roster,
}));

vi.mock("@assistant-ui/store", () => {
  const composer = {
    addAttachment: vi.fn(),
    getState: () => ({ text: "Is this part of the", attachments: [] }),
    setText: () => {},
    reset: () => {},
  };
  return {
    useAui: () => ({ composer: () => composer, thread: () => ({}) }),
    useAuiState: (selector: (value: unknown) => unknown) =>
      selector({
        composer: { isEditing: true, isEmpty: false, text: "Is this part of the", attachments: [] },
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

vi.mock("@/gateway/sessionIndexReadCache", () => ({ useSessionIndexEntry: () => undefined }));
vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => undefined,
  useChatModel: () => ({ revertQueuedModel: vi.fn() }),
}));
vi.mock("@/hooks/useStartAgentChat", () => ({ useStartAgentChat: () => vi.fn() }));
vi.mock("@/contexts/SidebarCollapseContext", () => ({
  useSidebarCollapse: () => ({ overrideHidden: false }),
}));

vi.mock("@/components/chat/AudioRecorder", () => ({ AudioRecorder: () => null }));
vi.mock("@/components/chat/ModelMenuPopover", () => ({ ModelMenuPopover: () => null }));
vi.mock("@/components/chat/EffortMenu", () => ({ EffortMenu: () => null }));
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

beforeEach(() => {
  send = vi.fn();
  state.queueDraft = send;
  state.roster = [];
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function blurTheInput() {
  render(<Composer started keyboardOpen={false} />);
  const input = document.querySelector("form textarea");
  expect(input).not.toBeNull();
  fireEvent.blur(input!, { relatedTarget: null });
}

describe("a typed draft and a blur (#756)", () => {
  it("does not send when a desktop with a touchscreen clicks away from the input", () => {
    // Primary pointer reported as a finger, but a mouse or trackpad is there.
    pointers({ primary: "coarse", anyFine: true });
    blurTheInput();
    expect(send).not.toHaveBeenCalled();
  });

  it("does not send when a desktop clicks away from the input", () => {
    pointers({ primary: "fine", anyFine: true });
    blurTheInput();
    expect(send).not.toHaveBeenCalled();
  });

  it("does not send when a phone's page loses focus to another app or tab", () => {
    pointers({ primary: "coarse", anyFine: false });
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    blurTheInput();
    expect(send).not.toHaveBeenCalled();
  });

  it("still sends when a phone's on-screen keyboard is put away", () => {
    pointers({ primary: "coarse", anyFine: false });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    blurTheInput();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

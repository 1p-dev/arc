/** @vitest-environment jsdom */

/**
 * A typed draft is sent only by Enter or the send button (#756).
 *
 * Losing focus never sends, on any device: not on a desktop when the person
 * clicks away to select text to copy, and not on a phone on the iOS
 * keyboard-dismiss gesture or a tap outside the input. The operator's ruling: putting the
 * keyboard away or tapping outside keeps the text in the input exactly as
 * typed, and tapping back in carries on from there.
 *
 * The harness is the one `a2a-composer-external-audience.test.tsx` uses: the
 * real Composer, its neighbours stubbed, and the queue hook as the send spy.
 *
 * A voice note whose send fails is kept too, and says why once.
 */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  agentName: "planner" as string | undefined,
  roster: [] as Array<Record<string, unknown>>,
  queueDraft: (() => undefined) as () => void,
  isRunning: false,
  setText: (() => undefined) as (text: string) => void,
  reset: (() => undefined) as () => void,
  toast: { error: vi.fn(), success: vi.fn() },
  recorder: { phase: "idle", streaming: false, elapsedMs: 0, level: 0 },
  recorderControls: {
    start: vi.fn(),
    stop: vi.fn(),
    cancel: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    restore: vi.fn(),
    setInputDevice: vi.fn(),
    setSending: vi.fn(),
    setWaiting: vi.fn(),
    setIdle: vi.fn(),
  },
  audio: { sendAudio: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: state.toast }));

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
  useAudioRecorder: () => [state.recorder, state.recorderControls],
}));

vi.mock("@/contexts/AudioRecordingContext", () => ({
  useAudioRecording: () => state.audio,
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
vi.mock("@/hooks/useStartAgentChat", () => ({ useStartAgentChat: () => vi.fn() }));
vi.mock("@/contexts/SidebarCollapseContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/contexts/SidebarCollapseContext")>();
  return {
    ...actual,
    useSidebarCollapse: () => ({ ...actual.SIDEBAR_COLLAPSE_DEFAULT_VALUE, overrideHidden: false }),
  };
});

vi.mock("@/components/chat/AudioRecorder", () => ({
  AudioRecorder: ({ onSend }: { onSend: () => void }) => (
    <button type="button" onClick={onSend}>Send voice note</button>
  ),
}));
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
import { SendPreAcceptError } from "@/lib/server-composer-queue";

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
  state.recorder.phase = "idle";
  state.toast.error.mockClear();
  state.recorderControls.restore.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const DRAFT = "Is this part of the";

/** The real composer with a half-typed draft in its input, focused. */
function typeADraft(): { input: HTMLTextAreaElement; submits: () => number } {
  render(<Composer started keyboardOpen={false} />);
  const input = document.querySelector<HTMLTextAreaElement>("form textarea");
  expect(input).not.toBeNull();
  let submitted = 0;
  input!.form!.addEventListener("submit", (event) => {
    submitted += 1;
    event.preventDefault();
  });
  input!.focus();
  fireEvent.change(input!, { target: { value: DRAFT } });
  // Mounting restores the (empty) saved draft through setText; only what
  // happens from here on is under test.
  setText.mockClear();
  reset.mockClear();
  return { input: input!, submits: () => submitted };
}

function blurTheInput() {
  const { input } = typeADraft();
  fireEvent.blur(input, { relatedTarget: null });
}

/** The draft is where it was: nothing sent, submitted, cleared or rewritten. */
function expectDraftKept(input: HTMLTextAreaElement, submits: () => number) {
  expect(send).not.toHaveBeenCalled();
  expect(submits()).toBe(0);
  expect(reset).not.toHaveBeenCalled();
  expect(setText).not.toHaveBeenCalled();
  expect(input.value).toBe(DRAFT);
}

describe("a typed draft and a blur (#756)", () => {
  it("keeps the draft in the input when a phone's keyboard is put away, and resumes it on tapping back in", () => {
    pointers({ primary: "coarse", anyFine: false });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { input, submits } = typeADraft();

    // The iOS checkmark or a swipe-down: the input loses focus to nothing.
    fireEvent.blur(input, { relatedTarget: null });
    input.blur();
    expectDraftKept(input, submits);

    // Tapping back into the input carries on with the same text.
    input.focus();
    fireEvent.focus(input);
    expect(document.activeElement).toBe(input);
    expectDraftKept(input, submits);
  });

  it("keeps the draft in the input when a phone's user taps outside it", () => {
    pointers({ primary: "coarse", anyFine: false });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { input, submits } = typeADraft();

    // A tap on the transcript: pointer and touch down, the input blurs, then
    // the tap lands as a click.
    const outside = document.body;
    fireEvent.pointerDown(outside, { pointerType: "touch" });
    fireEvent.touchStart(outside);
    fireEvent.blur(input, { relatedTarget: null });
    input.blur();
    fireEvent.touchEnd(outside);
    fireEvent.pointerUp(outside, { pointerType: "touch" });
    fireEvent.click(outside);
    expectDraftKept(input, submits);

    input.focus();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe(DRAFT);
  });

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

  it("still sends on an explicit Enter, so the harness can see a send at all", () => {
    // The positive control for every case above: while a reply runs, Enter
    // queues the draft through the same send path a blur used to take.
    pointers({ primary: "coarse", anyFine: false });
    state.isRunning = true;
    const { input } = typeADraft();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("a voice note whose send fails", () => {
  it.each([
    ["says nothing more when the server's reason is on screen already", new SendPreAcceptError("Pick another model."), []],
    ["says why when nothing has yet", new Error("Workspace is full."), [["Workspace is full."]]],
  ])("keeps the recording, and %s", async (_name, error, said) => {
    pointers({ primary: "fine", anyFine: true });
    const recording = { blob: new Blob(["voice"], { type: "audio/webm" }), durationMs: 1200 };
    state.recorder.phase = "recording";
    state.recorderControls.stop.mockResolvedValue(recording);
    state.audio.sendAudio.mockRejectedValue(error);
    render(<Composer started keyboardOpen={false} />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send voice note" }));
    });

    expect(state.recorderControls.restore.mock.calls).toEqual([[recording]]);
    expect(state.toast.error.mock.calls).toEqual(said);
  });
});

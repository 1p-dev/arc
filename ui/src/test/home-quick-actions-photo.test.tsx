/** @vitest-environment jsdom */

/**
 * The mobile new-chat landing's big Photo button, end to end through the real
 * Composer: tap the button, hand the input a file, and the file must reach the
 * composer's attachment state.
 *
 * The Composer pulls in the whole chat surface, so everything that is not the
 * attachment path is stubbed. What is deliberately NOT stubbed: the composer
 * component itself, the quick-action row, the hidden camera input, the change
 * handler, and `@/monitors/hooks`, which loads fine in jsdom and needs no
 * provider. Do not put a `vi.mock` factory back on that module: a factory
 * listing exports by hand replaces the WHOLE module, so the next hook the
 * composer reads gets a throwing proxy and reds this file over a feature it
 * has nothing to do with. That is what happened on 2026-09-20 with
 * `useAgentList`. If you must override one export, spread `importOriginal`.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  mobile: true,
  attachments: [] as File[],
  addAttachment: vi.fn(),
  recorderPhase: "idle" as string,
}));

vi.mock("@assistant-ui/store", () => {
  const composer = {
    addAttachment: (file: File) => {
      state.attachments.push(file);
      return state.addAttachment(file);
    },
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

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.mobile }));

vi.mock("@/hooks/useAudioRecorder", () => ({
  useAudioRecorder: () => [
    { phase: state.recorderPhase, streaming: false, elapsedMs: 0, level: 0 },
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
  useApiKeyExposureWarning: () => ({ requestSend: (send: () => void) => send(), warning: null }),
}));

vi.mock("@/hooks/useSpeakBackMode", () => ({
  useSpeakBackMode: () => ({ enabled: false, loading: false, updating: false, setEnabled: vi.fn() }),
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({
    queuedCount: 0,
    sessionKey: undefined,
    draftId: "draft-test",
    agentName: "Mai",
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

vi.mock("@/components/chat/AudioRecorder", () => ({ AudioRecorder: () => null }));
vi.mock("@/components/chat/model-picker/ModelEffortPicker", () => ({ ModelEffortPicker: () => null }));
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
import { HomeQuickActionsSlotContext } from "@/components/assistant-ui/thread/contexts";

beforeEach(() => {
  state.mobile = true;
  state.attachments = [];
  state.recorderPhase = "idle";
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

const photo = () => new File(["photo-bytes"], "photo.jpg", { type: "image/jpeg" });

/** The landing's own slot, under the greeting, as Thread provides it. */
const WithLandingSlot = ({ children }: { children: ReactNode }) => {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <div data-testid="hero">How can Mai help today?</div>
      <div ref={setSlot} data-home-quick-actions-slot />
      <HomeQuickActionsSlotContext.Provider value={slot}>
        {children}
      </HomeQuickActionsSlotContext.Provider>
    </>
  );
};

describe("mobile landing Photo button", () => {
  it("puts the chosen photo into the composer", async () => {
    render(<Composer homeQuickActions started={false} keyboardOpen={false} />);

    const clicked = { current: null as HTMLInputElement | null };
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (
      this: HTMLInputElement,
    ) {
      clicked.current = this;
    });

    fireEvent.click(screen.getByRole("button", { name: "Take a photo" }));
    expect(clicked.current).not.toBeNull();
    expect(clicked.current?.getAttribute("capture")).toBe("environment");

    fireEvent.change(clicked.current!, { target: { files: [photo()] } });

    await waitFor(() => expect(state.attachments).toHaveLength(1));
    expect(state.attachments[0]?.name).toBe("photo.jpg");
  });

  /**
   * The reported bug. Taking a photo hands the page to the camera; the file
   * comes back seconds later, and whatever the surface did in between must not
   * matter. The quick-action row is gated on five signals -- turn the phone
   * landscape and `isMobile` alone unmounts it. When the input belonged to the
   * row, React's delegated change listener never saw the file: no attachment,
   * no error, nothing.
   */
  it("keeps the photo when the quick-action row goes away mid-pick", async () => {
    const { rerender, container } = render(
      <Composer homeQuickActions started={false} keyboardOpen={false} />,
    );

    const clicked = { current: null as HTMLInputElement | null };
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (
      this: HTMLInputElement,
    ) {
      clicked.current = this;
    });
    fireEvent.click(screen.getByRole("button", { name: "Take a photo" }));
    const cameraInput = clicked.current!;

    // The phone is turned to take the picture: the row is mobile-only, so it
    // unmounts. Then the photo arrives.
    state.mobile = false;
    rerender(<Composer homeQuickActions started={false} keyboardOpen={false} />);
    expect(screen.queryByRole("button", { name: "Take a photo" })).not.toBeInTheDocument();
    expect(container.contains(cameraInput)).toBe(true);

    fireEvent.change(cameraInput, { target: { files: [photo()] } });

    await waitFor(() => expect(state.attachments).toHaveLength(1));
    expect(state.attachments[0]?.name).toBe("photo.jpg");
  });

  it("keeps the photo when the recorder opens mid-pick", async () => {
    const { rerender } = render(
      <Composer homeQuickActions started={false} keyboardOpen={false} />,
    );

    const clicked = { current: null as HTMLInputElement | null };
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (
      this: HTMLInputElement,
    ) {
      clicked.current = this;
    });
    fireEvent.click(screen.getByRole("button", { name: "Take a photo" }));
    const cameraInput = clicked.current!;

    state.recorderPhase = "recording";
    rerender(<Composer homeQuickActions started={false} keyboardOpen={false} />);
    fireEvent.change(cameraInput, { target: { files: [photo()] } });

    await waitFor(() => expect(state.attachments).toHaveLength(1));
  });
});

describe("mobile landing quick-action placement", () => {
  it("renders the row into the landing's slot under the greeting", () => {
    const { container } = render(
      <WithLandingSlot>
        <Composer
          homeQuickActions
          started={false}
          keyboardOpen={false}
          onVoiceCall={() => {}}
        />
      </WithLandingSlot>,
    );

    const slot = container.querySelector("[data-home-quick-actions-slot]")!;
    const row = container.querySelector("[data-home-quick-actions]")!;
    expect(slot.contains(row)).toBe(true);
    // In the slot the greeting's own bottom padding is the gap, so the row
    // must not also carry the margin it used above the composer.
    expect(row).not.toHaveClass("mb-9");
    expect(row).toHaveClass("pb-2");
    // All three targets travel with it.
    expect(screen.getByRole("button", { name: "Take a photo" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dictate a message" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start voice call" })).toBeInTheDocument();
  });

  it("still drives the composer's camera input from inside the slot", async () => {
    render(
      <WithLandingSlot>
        <Composer homeQuickActions started={false} keyboardOpen={false} />
      </WithLandingSlot>,
    );

    const clicked = { current: null as HTMLInputElement | null };
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (
      this: HTMLInputElement,
    ) {
      clicked.current = this;
    });
    fireEvent.click(screen.getByRole("button", { name: "Take a photo" }));
    fireEvent.change(clicked.current!, { target: { files: [photo()] } });

    await waitFor(() => expect(state.attachments).toHaveLength(1));
  });

  it("keeps the old place above the composer when no slot is offered", () => {
    const { container } = render(
      <Composer homeQuickActions started={false} keyboardOpen={false} />,
    );

    const row = container.querySelector("[data-home-quick-actions]")!;
    expect(row).toHaveClass("mb-9");
    expect(container.querySelector("[data-home-quick-actions-slot]")).toBeNull();
  });

  it("shows nothing on desktop, slot or no slot", () => {
    state.mobile = false;
    const { container } = render(
      <WithLandingSlot>
        <Composer homeQuickActions started={false} keyboardOpen={false} />
      </WithLandingSlot>,
    );

    expect(container.querySelector("[data-home-quick-actions]")).toBeNull();
    expect(container.querySelector("[data-home-quick-actions-slot]")).toBeEmptyDOMElement();
  });
});

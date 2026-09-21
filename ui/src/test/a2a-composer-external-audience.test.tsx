/** @vitest-environment jsdom */

/**
 * The external-audience line, decided inside the real Composer.
 *
 * `remote-author-presentation.test.tsx` pins the sentence and the leaf that
 * draws it; neither of them would notice if the composer stopped asking. The
 * decision lives in the component -- roster lookup, execution kind, display
 * name -- so it is pinned where it is made.
 *
 * The third case is the one that reads as unnecessary and is not: an empty
 * roster is the ordinary state of a cold page, before the agents monitor has
 * answered, and the composer must render then with no notice rather than throw.
 * Only `useAgentList` is replaced, and by the real module with one export
 * swapped: a factory listing exports by hand is what broke this surface on
 * 2026-09-20, when a feature added a hook the mock had never heard of.
 */

import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  agentName: "planner" as string | undefined,
  roster: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => state.roster,
}));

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
  useApiKeyExposureWarning: () => ({ requestSend: (send: () => void) => send(), warning: null }),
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
import { externalAudienceNotice } from "@/lib/a2a-connections";

const notice = () => document.querySelector("[data-external-audience-notice]");

beforeEach(() => {
  state.agentName = "planner";
  state.roster = [];
});

afterEach(() => {
  cleanup();
});

describe("the composer of a chat with a shared agent", () => {
  it("says where the words go, under the name the roster carries", () => {
    state.roster = [
      { id: "planner", name: "planner", identity: { name: "Planner" }, executionKind: "a2a" },
    ];

    render(<Composer started={false} keyboardOpen={false} />);

    expect(notice()).not.toBeNull();
    expect(screen.getByText(externalAudienceNotice("Planner"))).toBeInTheDocument();
  });

  it("says nothing in a chat that stays on this instance", () => {
    state.roster = [
      { id: "planner", name: "planner", identity: { name: "Planner" }, executionKind: "embedded" },
    ];

    render(<Composer started={false} keyboardOpen={false} />);

    expect(notice()).toBeNull();
  });

  /**
   * The roster arrives over the gateway, so every composer renders at least
   * once without it. No agent list means no notice and no throw -- the state
   * the real `useAgentList` returns before the monitor has answered.
   */
  it("renders before the roster has arrived, with nothing to say yet", () => {
    state.roster = [];

    render(<Composer started={false} keyboardOpen={false} />);

    expect(notice()).toBeNull();
    expect(document.querySelector("form")).not.toBeNull();
  });
});

/** @vitest-environment jsdom */

import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAui, useAuiState } from "@assistant-ui/store";

const ENTRY_ID = "req-held-1";

const state = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
  chatSyncOverrides: {} as Record<string, unknown>,
  requestOverride: null as null | ((method: string, params: Record<string, unknown>) => Promise<unknown> | undefined),
  uploadChatAttachment: vi.fn(),
}));

const gateway = vi.hoisted(() => ({
  request: vi.fn(async (method: string, params: Record<string, unknown>) => {
    state.calls.push({ method, params });
    const overridden = state.requestOverride?.(method, params);
    if (overridden !== undefined) return overridden;
    if (method === "operator.replyToRequest") {
      return {
        ok: true,
        payload: {
          ok: true,
          requestId: params.requestId,
          runId: "run-edited-1",
          userMessageId: "msg-edited-1",
          sessionKey: "agent:planner:main",
          replyTurnAt: new Date().toISOString(),
          request: { id: params.requestId },
        },
      };
    }
    return {
      ok: true,
      payload: {
        ok: true,
        requestId: params.requestId,
        deliveryId: params.deliveryId ?? "del-1",
        idempotencyKey: "k-1",
        runId: "run-retry-1",
      },
    };
  }),
  on: vi.fn(() => () => {}),
  onStatus: vi.fn(() => () => {}),
  status: "connected",
}));

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/contexts/SessionContext", () => ({
  parseAgentIdFromKey: (key: string) => key.split(":")[1] ?? null,
  useSession: () => ({ setChatActive: vi.fn() }),
}));
vi.mock("@/hooks/useAgentUsage", () => ({ recordAgentUsage: vi.fn() }));
vi.mock("@/hooks/useChatSync", () => ({
  useChatSync: () => ({
    messages: [],
    queuedMessages: [],
    queuedCount: 0,
    isRunning: false,
    isLoadingHistory: false,
    initialHistoryReady: true,
    isQueuePaused: false,
    modelOverride: null,
    sessionThinkingLevel: null,
    sessionThinkingLevelIsOverride: null,
    sessionFastMode: null,
    sessionModelFallback: null,
    hasMoreOlder: false,
    loadOlder: vi.fn().mockResolvedValue(false),
    sendMessage: vi.fn(),
    enqueueSessionSettingsChange: vi.fn(),
    removeQueuedMessage: vi.fn(),
    updateQueuedMessage: vi.fn(),
    moveQueuedMessage: vi.fn(),
    clearQueuedMessages: vi.fn(),
    editingQueuedId: null,
    startEditingQueued: vi.fn(),
    stopEditingQueued: vi.fn(),
    pauseQueue: vi.fn(),
    resumeQueue: vi.fn(),
    cancelRun: vi.fn(),
    ...state.chatSyncOverrides,
  }),
}));
vi.mock("@/lib/chat-attachment-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-attachment-store")>()),
  buildSignedWorkspaceFileUrl: vi.fn(async () => "https://example.test/signed"),
  uploadChatAttachment: state.uploadChatAttachment,
}));
vi.mock("@/contexts/ChatModelContext", async () =>
  (await import("@/test/helpers/chat-model-context")).chatModelContextMock(),
);
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useSurfacePresence", () => ({ useSurfacePresence: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, allProjects: false, scopeProjectId: undefined }),
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));
vi.mock("@/monitors/projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/projects")>()),
  DEFAULT_PROJECT_ID: "default",
  stampSessionProject: vi.fn(),
}));
vi.mock("@/lib/voice-media-store", () => ({
  getVoiceMediaStore: () => ({ deleteJob: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

import { AgentRuntimeProvider } from "@/components/assistant-ui/AgentRuntimeProvider";
import type { InboxEntryRuntimeSource } from "@/components/assistant-ui/InboxEntryRuntime";
import Thread from "@/components/assistant-ui/thread";
import { QueuedMessagesPanel } from "@/components/assistant-ui/thread/queued-messages";
import { ChatWaitingForResetLine, WaitingForResetNotice } from "@/components/chat/WaitingForResetNotice";
import { TooltipProvider } from "@/components/ui/tooltip";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";
import type { InboxHeldReply } from "@/gateway/inbox-conversation-wire";

const matchMedia = window.matchMedia;
beforeAll(() => {
  window.matchMedia = (query: string) => ({ ...matchMedia(query), matches: query.includes("prefers-reduced-motion") });
});
afterAll(() => {
  window.matchMedia = matchMedia;
});

function ComposerProbe({
  onReady,
}: {
  onReady: (api: { send: () => void; setText: (t: string) => void; addAttachment: (file: File) => Promise<void> }) => void;
}) {
  const aui = useAui();
  const text = useAuiState((s) => s.composer.text);
  useEffect(() => {
    onReady({
      send: () => aui.composer().send(),
      setText: (t: string) => aui.composer().setText(t),
      addAttachment: (file: File) => aui.composer().addAttachment(file),
    });
  }, [aui, onReady]);
  return <div data-testid="composer-text">{text}</div>;
}

function renderEntry(
  heldReplies?: readonly InboxHeldReply[],
  onHeldChange = vi.fn(),
  onOpenChat?: (sessionKey: string) => void,
  extra: Partial<InboxEntryRuntimeSource> = {},
) {
  let api: { send: () => void; setText: (t: string) => void; addAttachment: (file: File) => Promise<void> } = {
    send: () => {},
    setText: () => {},
    addAttachment: async () => {},
  };
  const source: InboxEntryRuntimeSource = {
    requestId: ENTRY_ID,
    messages: [],
    loading: false,
    working: null,
    heldReplies,
    onHeldChange,
    onOpenChat,
    ...extra,
  };
  const view = render(
    <AgentRuntimeProvider agentName="planner" inboxEntry={source} presenceSurface={null}>
      <ChatWaitingForResetLine />
      <QueuedMessagesPanel />
      <ComposerProbe onReady={(ready) => { api = ready; }} />
    </AgentRuntimeProvider>,
  );
  return {
    ...view,
    onHeldChange,
    send: () => api.send(),
    setText: (t: string) => api.setText(t),
    addAttachment: (file: File) => api.addAttachment(file),
  };
}

describe("Inbox held and waiting reply surface", () => {
  beforeEach(() => {
    state.calls = [];
    state.chatSyncOverrides = {};
    state.requestOverride = null;
    state.uploadChatAttachment.mockReset();
    gateway.request.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("shows Open chat as main button on context overflow when Inbox can open the chat, and Discard calls operator RPC", async () => {
    const onOpenChat = vi.fn();
    renderEntry(
      [
        {
          deliveryId: "del-words-1",
          idempotencyKey: "inbox-reply:req-held-1:1",
          sessionKey: "agent:planner:main",
          kind: "reply",
          state: "held",
          words: "Please cap the hotel line at 180 per night.",
          fileNames: [],
          deliveryIssue: "Context overflow: prompt too large for the model.",
          createdAt: "2026-12-28T07:00:00.000Z",
          updatedAt: "2026-12-28T07:01:00.000Z",
        },
      ],
      vi.fn(),
      onOpenChat,
    );

    expect(screen.getByText("1 held")).toBeInTheDocument();
    expect(screen.getByText("Couldn’t send")).toBeInTheDocument();
    expect(screen.getByText("Please cap the hotel line at 180 per night.")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "This chat has grown too long for its model. Open the chat to compact it or pick a larger model.",
    );
    const openChatBtn = screen.getByRole("button", { name: "Open chat" });
    expect(openChatBtn.className).toContain("bg-primary");
    fireEvent.click(openChatBtn);
    expect(onOpenChat).toHaveBeenCalledWith("agent:planner:main");

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() =>
      expect(state.calls).toContainEqual({
        method: "operator.discardHeldReply",
        params: { requestId: ENTRY_ID, deliveryId: "del-words-1" },
      }),
    );
  });

  it("renders Try again as main button on a retryable held reply and routes it through operator.retryHeldReply", async () => {
    const { onHeldChange } = renderEntry([
      {
        deliveryId: "del-words-retry-1",
        idempotencyKey: "inbox-reply:req-held-1:retry-1",
        sessionKey: "agent:planner:main",
        kind: "reply",
        state: "held",
        words: "Please cap the hotel line at 180 per night.",
        fileNames: [],
        deliveryIssue: "The provider does not offer this model on the connected account.",
        createdAt: "2026-12-28T07:00:00.000Z",
        updatedAt: "2026-12-28T07:01:00.000Z",
      },
    ]);

    const tryAgain = screen.getByRole("button", { name: "Try again" });
    expect(tryAgain.className).toContain("bg-primary");
    fireEvent.click(tryAgain);
    await waitFor(() =>
      expect(state.calls).toContainEqual({
        method: "operator.retryHeldReply",
        params: { requestId: ENTRY_ID, deliveryId: "del-words-retry-1" },
      }),
    );
    expect(onHeldChange).toHaveBeenCalledTimes(1);
  });

  it("makes Edit primary on a file-at-fault held reply, puts words back in the composer, and discards the old row on send", async () => {
    const { send } = renderEntry([
      {
        deliveryId: "del-file-1",
        idempotencyKey: "inbox-reply:req-held-1:2",
        sessionKey: "agent:planner:main",
        kind: "reply",
        state: "held",
        words: "Please check the updated hotel breakdown in this file.",
        fileNames: ["q3-offsite-budget.pdf"],
        deliveryIssue: "Workspace attachment could not be resolved",
        attachmentAtFault: true,
        createdAt: "2026-12-28T07:00:00.000Z",
        updatedAt: "2026-12-28T07:01:00.000Z",
      },
    ]);

    expect(screen.getByText("q3-offsite-budget.pdf")).toBeInTheDocument();
    const header = document.querySelector("[data-error-held-queue-header='true']") as HTMLElement;
    fireEvent.click(within(header).getByRole("button", { name: "Edit" }));
    await waitFor(() =>
      expect(screen.getByTestId("composer-text")).toHaveTextContent(
        "Please check the updated hotel breakdown in this file.",
      ),
    );

    await act(async () => {
      send();
    });
    await waitFor(() => {
      expect(state.calls.some((c) => c.method === "operator.replyToRequest")).toBe(true);
      expect(state.calls).toContainEqual({
        method: "operator.discardHeldReply",
        params: { requestId: ENTRY_ID, deliveryId: "del-file-1" },
      });
    });
  });

  it("shows WaitingForResetNotice and queued words while Arc retries an outage, without Switch model", async () => {
    vi.useFakeTimers();
    try {
      const now = new Date(2026, 11, 28, 8, 0, 0).getTime();
      vi.setSystemTime(now);
      const nextTry = now + 15 * 60_000;

      renderEntry([
        {
          deliveryId: "del-wait-1",
          idempotencyKey: "inbox-reply:req-held-1:3",
          sessionKey: "agent:planner:main",
          kind: "reply",
          state: "waiting",
          words: "Please cap the hotel line at 180 per night.",
          fileNames: [],
          nextAttemptAt: new Date(nextTry).toISOString(),
          outage: true,
          createdAt: "2026-12-28T07:00:00.000Z",
          updatedAt: "2026-12-28T07:05:00.000Z",
        },
      ]);

      expect(screen.getByRole("status")).toHaveTextContent(
        "No model can answer this chat right now. Arc tries again at 08:15",
      );
      expect(screen.queryByRole("button", { name: "Switch model" })).toBeNull();
      expect(screen.queryByTitle("Edit")).toBeNull();
      expect(screen.getByText("Please cap the hotel line at 180 per night.")).toBeInTheDocument();
      expect(screen.queryByText("Couldn’t send")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Run now" }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(state.calls).toContainEqual({
        method: "operator.retryHeldReply",
        params: { requestId: ENTRY_ID, deliveryId: "del-wait-1" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the user's AM/PM clock in a chat notice while keeping 24-hour time inside an Inbox entry", () => {
    vi.useFakeTimers();
    const originalToLocaleTimeString = Date.prototype.toLocaleTimeString;
    const localeSpy = vi.spyOn(Date.prototype, "toLocaleTimeString").mockImplementation(function (
      this: Date,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      const effective = Array.isArray(locales) && locales.length === 0 ? "en-US" : (locales ?? "en-US");
      return originalToLocaleTimeString.call(this, effective, options);
    });
    try {
      const now = new Date(2026, 11, 28, 15, 0, 0).getTime();
      vi.setSystemTime(now);
      const nextTry = new Date(2026, 11, 28, 15, 10, 0).getTime();
      const nextTryIso = new Date(nextTry).toISOString();
      const expectedChatClock = originalToLocaleTimeString.call(new Date(nextTry), "en-US", {
        hour: "2-digit",
        minute: "2-digit",
      });
      expect(expectedChatClock).toMatch(/0?3:10[\s\u202f]PM/);

      const chat = render(<WaitingForResetNotice account="Work" until={nextTryIso} now={now} />);
      expect(screen.getByRole("status")).toHaveTextContent(`Waiting for Work to reset at ${expectedChatClock}`);
      expect(screen.getByRole("status").textContent).not.toContain("15:10");
      chat.unmount();

      renderEntry([
        {
          deliveryId: "del-wait-clock-1",
          idempotencyKey: "inbox-reply:req-held-1:clock-1",
          sessionKey: "agent:planner:main",
          kind: "reply",
          state: "waiting",
          words: "Keep the 24-hour clock inside Inbox.",
          fileNames: [],
          nextAttemptAt: nextTryIso,
          account: "Work",
          createdAt: "2026-12-28T14:00:00.000Z",
          updatedAt: "2026-12-28T14:05:00.000Z",
        },
      ]);

      expect(screen.getByRole("status")).toHaveTextContent("Waiting for Work to reset at 15:10");
      expect(screen.getByRole("status").textContent).not.toMatch(/AM|PM/i);
    } finally {
      localeSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("clears the edit replacement when the composer is emptied, so a later unrelated reply never discards the held row", async () => {
    const { send, setText } = renderEntry([
      {
        deliveryId: "del-edit-cancel-1",
        idempotencyKey: "inbox-reply:req-held-1:cancel-1",
        sessionKey: "agent:planner:main",
        kind: "reply",
        state: "held",
        words: "Original held reply",
        fileNames: ["spec.pdf"],
        deliveryIssue: "Workspace attachment could not be resolved",
        attachmentAtFault: true,
        createdAt: "2026-12-28T07:00:00.000Z",
        updatedAt: "2026-12-28T07:01:00.000Z",
      },
    ]);

    const header = document.querySelector("[data-error-held-queue-header='true']") as HTMLElement;
    fireEvent.click(within(header).getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(screen.getByTestId("composer-text")).toHaveTextContent("Original held reply"));

    // Clear the composer completely, then write and send a brand-new unrelated reply.
    act(() => setText(""));
    await waitFor(() => expect(screen.getByTestId("composer-text")).toHaveTextContent(""));
    act(() => setText("A totally separate follow-up"));
    await waitFor(() => expect(screen.getByTestId("composer-text")).toHaveTextContent("A totally separate follow-up"));

    await act(async () => {
      send();
    });
    await waitFor(() => expect(state.calls.some((c) => c.method === "operator.replyToRequest")).toBe(true));
    expect(state.calls.some((c) => c.method === "operator.discardHeldReply")).toBe(false);
  });

  it("awaits discardHeldReply and notifies onHeldChange after an edited replacement reply is accepted", async () => {
    const { send, onHeldChange } = renderEntry([
      {
        deliveryId: "del-edit-await-1",
        idempotencyKey: "inbox-reply:req-held-1:await-1",
        sessionKey: "agent:planner:main",
        kind: "reply",
        state: "held",
        words: "Please check the updated hotel breakdown.",
        fileNames: ["budget.pdf"],
        deliveryIssue: "Workspace attachment could not be resolved",
        attachmentAtFault: true,
        createdAt: "2026-12-28T07:00:00.000Z",
        updatedAt: "2026-12-28T07:01:00.000Z",
      },
    ]);

    const header = document.querySelector("[data-error-held-queue-header='true']") as HTMLElement;
    fireEvent.click(within(header).getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(screen.getByTestId("composer-text")).toHaveTextContent("Please check the updated hotel breakdown."));

    await act(async () => {
      send();
    });
    await waitFor(() => expect(onHeldChange).toHaveBeenCalledTimes(1));
    expect(state.calls).toContainEqual({
      method: "operator.discardHeldReply",
      params: { requestId: ENTRY_ID, deliveryId: "del-edit-await-1" },
    });
  });

  it("shows a held answer on a settled read-only entry and routes its Try again with deliveryId", async () => {
    const { onHeldChange } = renderEntry(
      [
        {
          deliveryId: "del-ans-1",
          idempotencyKey: "inbox-answer:req-held-1:1",
          sessionKey: "agent:planner:main",
          kind: "answer",
          state: "held",
          words: "Approve",
          fileNames: [],
          deliveryIssue: "The provider does not offer this model on the connected account.",
          createdAt: "2026-12-28T07:00:00.000Z",
          updatedAt: "2026-12-28T07:01:00.000Z",
        },
      ],
      vi.fn(),
      undefined,
      { requestId: "", heldRequestId: ENTRY_ID },
    );

    expect(screen.getByText("Approve")).toBeInTheDocument();
    expect(screen.queryByTitle("Edit")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(state.calls).toContainEqual({
        method: "operator.retryHeldReply",
        params: { requestId: ENTRY_ID, deliveryId: "del-ans-1" },
      }),
    );
    expect(onHeldChange).toHaveBeenCalledTimes(1);
  });

  it("targets explicit deliveryIds on Run now, Try again, and Discard with mixed held + waiting replies", async () => {
    vi.useFakeTimers();
    try {
      const now = new Date(2026, 11, 28, 8, 0, 0).getTime();
      vi.setSystemTime(now);
      const onOpenChat = vi.fn();
      renderEntry(
        [
          {
            deliveryId: "del-held-overflow",
            idempotencyKey: "inbox-reply:req-held-1:h1",
            sessionKey: "agent:planner:main",
            kind: "reply",
            state: "held",
            words: "First held reply",
            fileNames: [],
            deliveryIssue: "Context overflow: prompt too large for the model.",
            createdAt: "2026-12-28T07:00:00.000Z",
            updatedAt: "2026-12-28T07:01:00.000Z",
          },
          {
            deliveryId: "del-held-retryable",
            idempotencyKey: "inbox-reply:req-held-1:h2",
            sessionKey: "agent:planner:main",
            kind: "reply",
            state: "held",
            words: "Second held reply",
            fileNames: [],
            deliveryIssue: "The provider does not offer this model on the connected account.",
            createdAt: "2026-12-28T07:02:00.000Z",
            updatedAt: "2026-12-28T07:03:00.000Z",
          },
          {
            deliveryId: "del-waiting-only",
            idempotencyKey: "inbox-reply:req-held-1:w1",
            sessionKey: "agent:planner:main",
            kind: "reply",
            state: "waiting",
            words: "Third waiting reply",
            fileNames: [],
            nextAttemptAt: new Date(now + 15 * 60_000).toISOString(),
            outage: true,
            createdAt: "2026-12-28T07:04:00.000Z",
            updatedAt: "2026-12-28T07:05:00.000Z",
          },
        ],
        vi.fn(),
        onOpenChat,
      );

      // Mixed held reasons: Try again must stay visible (not hidden by Open chat).
      const header = document.querySelector("[data-error-held-queue-header='true']") as HTMLElement;
      expect(within(header).getByRole("button", { name: "Try again" })).toBeInTheDocument();

      // Run now retries ONLY the waiting row's deliveryId.
      fireEvent.click(screen.getByRole("button", { name: "Run now" }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(state.calls.filter((c) => c.method === "operator.retryHeldReply")).toEqual([
        { method: "operator.retryHeldReply", params: { requestId: ENTRY_ID, deliveryId: "del-waiting-only" } },
      ]);

      // Header Try again retries ONLY the held rows, each with its deliveryId.
      state.calls = [];
      fireEvent.click(within(header).getByRole("button", { name: "Try again" }));
      await act(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      expect(state.calls.filter((c) => c.method === "operator.retryHeldReply")).toEqual([
        { method: "operator.retryHeldReply", params: { requestId: ENTRY_ID, deliveryId: "del-held-overflow" } },
        { method: "operator.retryHeldReply", params: { requestId: ENTRY_ID, deliveryId: "del-held-retryable" } },
      ]);

      // Header Discard discards every row by explicit deliveryId.
      state.calls = [];
      fireEvent.click(within(header).getByRole("button", { name: "Discard" }));
      await act(async () => {
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
      expect(state.calls.filter((c) => c.method === "operator.discardHeldReply")).toEqual([
        { method: "operator.discardHeldReply", params: { requestId: ENTRY_ID, deliveryId: "del-held-overflow" } },
        { method: "operator.discardHeldReply", params: { requestId: ENTRY_ID, deliveryId: "del-held-retryable" } },
        { method: "operator.discardHeldReply", params: { requestId: ENTRY_ID, deliveryId: "del-waiting-only" } },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("calls multi-row discard one after another so the server never races concurrent thread updates", async () => {
    let releaseFirst!: () => void;
    state.requestOverride = (method, params) => {
      if (method === "operator.discardHeldReply" && params.deliveryId === "del-seq-1") {
        return new Promise((resolve) => {
          releaseFirst = () =>
            resolve({
              ok: true,
              payload: { ok: true, requestId: params.requestId, deliveryId: "del-seq-1", idempotencyKey: "k1" },
            });
        });
      }
      return undefined;
    };

    const { onHeldChange } = renderEntry([
      {
        deliveryId: "del-seq-1",
        idempotencyKey: "inbox-reply:req-held-1:seq-1",
        sessionKey: "agent:planner:main",
        kind: "reply",
        state: "held",
        words: "First held reply",
        fileNames: [],
        deliveryIssue: "The provider does not offer this model on the connected account.",
        createdAt: "2026-12-28T07:00:00.000Z",
        updatedAt: "2026-12-28T07:01:00.000Z",
      },
      {
        deliveryId: "del-seq-2",
        idempotencyKey: "inbox-reply:req-held-1:seq-2",
        sessionKey: "agent:planner:main",
        kind: "reply",
        state: "held",
        words: "Second held reply",
        fileNames: [],
        deliveryIssue: "The provider does not offer this model on the connected account.",
        createdAt: "2026-12-28T07:02:00.000Z",
        updatedAt: "2026-12-28T07:03:00.000Z",
      },
    ]);

    const header = document.querySelector("[data-error-held-queue-header='true']") as HTMLElement;
    fireEvent.click(within(header).getByRole("button", { name: "Discard" }));
    await waitFor(() =>
      expect(state.calls.filter((c) => c.method === "operator.discardHeldReply")).toHaveLength(1),
    );
    expect(state.calls.filter((c) => c.method === "operator.discardHeldReply")).toEqual([
      { method: "operator.discardHeldReply", params: { requestId: ENTRY_ID, deliveryId: "del-seq-1" } },
    ]);
    expect(onHeldChange).not.toHaveBeenCalled();

    releaseFirst();
    await waitFor(() =>
      expect(state.calls.filter((c) => c.method === "operator.discardHeldReply")).toEqual([
        { method: "operator.discardHeldReply", params: { requestId: ENTRY_ID, deliveryId: "del-seq-1" } },
        { method: "operator.discardHeldReply", params: { requestId: ENTRY_ID, deliveryId: "del-seq-2" } },
      ]),
    );
    await waitFor(() => expect(onHeldChange).toHaveBeenCalledTimes(1));
  });

  it("keeps the edit replacement armed after a fast send failure restores the draft, and drops it on AbortError", async () => {
    let replyMode: "fail" | "ok" = "fail";
    state.requestOverride = (method) => {
      if (method !== "operator.replyToRequest") return undefined;
      if (replyMode === "fail") return Promise.resolve({ ok: false, error: { message: "Temporary send failure" } });
      return undefined;
    };

    const { send, setText, addAttachment } = renderEntry([
      {
        deliveryId: "del-fast-fail-1",
        idempotencyKey: "inbox-reply:req-held-1:fast-fail-1",
        sessionKey: "agent:planner:main",
        kind: "reply",
        state: "held",
        words: "Edited reply text",
        fileNames: ["spec.pdf"],
        deliveryIssue: "Workspace attachment could not be resolved",
        attachmentAtFault: true,
        createdAt: "2026-12-28T07:00:00.000Z",
        updatedAt: "2026-12-28T07:01:00.000Z",
      },
    ]);

    const header = document.querySelector("[data-error-held-queue-header='true']") as HTMLElement;
    fireEvent.click(within(header).getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(screen.getByTestId("composer-text")).toHaveTextContent("Edited reply text"));

    // Fast failure restores the draft AND keeps the replacement mark armed through passive effects.
    await act(async () => {
      send();
    });
    await waitFor(() => expect(screen.getByTestId("composer-text")).toHaveTextContent("Edited reply text"));
    expect(state.calls.some((c) => c.method === "operator.discardHeldReply")).toBe(false);

    // Resending the restored draft now succeeds and discards the held row.
    replyMode = "ok";
    await act(async () => {
      send();
    });
    await waitFor(() =>
      expect(state.calls).toContainEqual({
        method: "operator.discardHeldReply",
        params: { requestId: ENTRY_ID, deliveryId: "del-fast-fail-1" },
      }),
    );

    // AbortError during attachment upload leaves the box empty and must NOT leave the replacement mark armed.
    state.calls = [];
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    state.uploadChatAttachment.mockRejectedValueOnce(abortErr);
    fireEvent.click(within(header).getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(screen.getByTestId("composer-text")).toHaveTextContent("Edited reply text"));
    await act(async () => {
      await addAttachment(new File(["pdf"], "new-spec.pdf", { type: "application/pdf" }));
    });
    await act(async () => {
      send();
    });
    await waitFor(() => expect(state.uploadChatAttachment).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId("composer-text")).toHaveTextContent(""));

    act(() => setText("Unrelated later reply"));
    await waitFor(() => expect(screen.getByTestId("composer-text")).toHaveTextContent("Unrelated later reply"));
    await act(async () => {
      send();
    });
    await waitFor(() => expect(state.calls.some((c) => c.method === "operator.replyToRequest")).toBe(true));
    expect(state.calls.some((c) => c.method === "operator.discardHeldReply")).toBe(false);
  });

  it("mounts QueuedMessagesPanel in readOnly Thread only for an Inbox entry, never for an ordinary read-only chat", async () => {
    if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = () => {};
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      },
    );
    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      state.chatSyncOverrides = {
        queuedCount: 1,
        isQueuePaused: true,
        queuePauseReason: "error",
        queuedMessages: [
          {
            kind: "message",
            id: "ordinary-held-1",
            state: "failed",
            cancellable: true,
            deliveryIssue: "The provider does not offer this model on the connected account.",
            preview: { role: "user", content: "Ordinary read-only chat held row" },
          },
        ],
      };

      const { unmount } = render(
        <QueryClientProvider client={qc}>
          <VoiceSettingsProvider>
            <TooltipProvider>
              <MemoryRouter>
                <AgentRuntimeProvider agentName="planner" sessionKey="agent:planner:main" readOnly presenceSurface={null}>
                  <Thread readOnly readOnlyNotice="Read-only chat" />
                </AgentRuntimeProvider>
              </MemoryRouter>
            </TooltipProvider>
          </VoiceSettingsProvider>
        </QueryClientProvider>,
      );

      expect(screen.getByText("Read-only chat")).toBeInTheDocument();
      expect(screen.queryByText("Ordinary read-only chat held row")).toBeNull();
      expect(screen.queryByText("Couldn’t send")).toBeNull();
      unmount();

      render(
        <QueryClientProvider client={qc}>
          <VoiceSettingsProvider>
            <TooltipProvider>
              <MemoryRouter>
                <AgentRuntimeProvider
                  agentName="planner"
                  presenceSurface={null}
                  inboxEntry={{
                    requestId: "",
                    heldRequestId: ENTRY_ID,
                    messages: [],
                    loading: false,
                    heldReplies: [
                      {
                        deliveryId: "del-ro-ans-1",
                        idempotencyKey: "inbox-answer:req-held-1:ro-1",
                        sessionKey: "agent:planner:main",
                        kind: "answer",
                        state: "held",
                        words: "Approve settled entry",
                        fileNames: [],
                        deliveryIssue: "The provider does not offer this model on the connected account.",
                        createdAt: "2026-12-28T07:00:00.000Z",
                        updatedAt: "2026-12-28T07:01:00.000Z",
                      },
                    ],
                  }}
                >
                  <Thread readOnly readOnlyNotice="This entry is settled." />
                </AgentRuntimeProvider>
              </MemoryRouter>
            </TooltipProvider>
          </VoiceSettingsProvider>
        </QueryClientProvider>,
      );

      expect(screen.getByText("This entry is settled.")).toBeInTheDocument();
      expect(screen.getByText("Approve settled entry")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("shows neither held strip nor waiting notice when an older runtime omits heldReplies", () => {
    renderEntry(undefined);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText("Couldn’t send")).toBeNull();
    expect(screen.queryByText("1 queued")).toBeNull();
  });
});

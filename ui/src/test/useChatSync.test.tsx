/** @vitest-environment jsdom */

import { useEffect, type ReactNode } from "react";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type ThreadMessageLike as AuiThreadMessageLike,
} from "@assistant-ui/react";
import { ThreadMessageList } from "@/components/assistant-ui/thread/ThreadMessageList";
import { GatewayContext } from "@/gateway/store";
import { beginEarlyChatOpen } from "@/gateway/chatOpenCoordinator";
import { GatewayRequestError } from "@/gateway/requestError";
import { useChatSync } from "@/hooks/useChatSync";
import { DELIVERY_RETRY_ISSUE } from "@/hooks/useChatQueueReconcile";
import { convertToThreadMessages } from "@/lib/message-converter";
import { chatDebug } from "@/lib/chat-debug";
import { withHiddenKickoff } from "@/lib/hiddenKickoff";
import { appendAttachmentManifest } from "@/lib/chat-attachment-store";
import { markModelCatalogChanged } from "@/gateway/modelCatalogRevision";

const mocks = vi.hoisted(() => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));

/**
 * A recording long enough to need the runtime's segmented pipeline, and so the
 * durable queue. Short voice notes deliberately take the ordinary path instead,
 * where they are decoded on arrival and steer like any other message, so the
 * durable-delivery behaviours below only apply above this line.
 */
const LONG_VOICE_NOTE_BYTES = 24_000_000;
vi.mock("sonner", () => ({ toast: { error: mocks.toastError, success: mocks.toastSuccess } }));

class MockGatewayClient {
  status = "connected";
  error = null;
  // Read by the transcript seed cache's connection-scoped keys.
  httpBaseUrl = "mock://gateway";
  snapshot: { bootedAtMs?: number } | null = null;
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = null;
  historyPayload: Record<string, unknown> = {
    messages: [],
    status: null,
    activeRunId: null,
  };
  orchestrationEvents: Record<string, unknown>[] = [];
  historyPageGate: Promise<void> | null = null;
  messagesOpenGate: Promise<void> | null = null;
  messagesOpenBeforeResponse: (() => void) | null = null;
  messagesOpenFails = false;
  messagesOpenSessionPending = false;
  /** Answer the open with `activity: null`, as the runtime does when its activity snapshot throws. */
  messagesOpenActivityUnavailable = false;
  agentResponse: { ok: boolean; payload?: Record<string, unknown>; error?: Record<string, unknown> } | null = null;
  agentGate: Promise<void> | null = null;
  chatSendGate: Promise<void> | null = null;
  chatSendRequestsInFlight = 0;
  maxChatSendRequestsInFlight = 0;
  historyPageGatesBySession = new Map<string, Promise<void>>();
  historyPageRequestsInFlight = 0;
  maxHistoryPageRequestsInFlight = 0;
  historyPageSupported = true;
  /** Answer a backward page's hasMore the way the runtime does once it has
   *  checked the rows below the window: true only when a listed row lies
   *  below it. The listed rows stand for what the runtime renders, so seqs a
   *  history skips are suppressed rows such as the session-open markers. Off,
   *  hasMore is true whenever the window starts above seq 1, which is also the
   *  runtime's answer when it cannot rule out a row below. */
  backwardHasMoreFromListedRows = false;
  targetedMessageSubscriptionsSupported = true;
  activitySupported = true;
  /** chat.activity answers ok with no snapshot in it. */
  activityAnswersEmpty = false;
  /** Holds back the next chat.activity answer, taken at the time of the request, until it resolves. */
  activityGateOnce: Promise<void> | null = null;
  deliveryStatusPayloads = new Map<string, Record<string, unknown>>();
  /** What `chat.deliveryCancel` answers, by idempotency key; cancelled when absent. */
  deliveryCancelPayloads = new Map<string, Record<string, unknown>>();
  appendMessagePayloads = new Map<string, Record<string, unknown>>();
  requestObserver: ((method: string, params: Record<string, unknown>) => void) | null = null;

  private eventSubs = new Map<string, Set<(payload: unknown) => void>>();
  private statusSubs = new Set<(status: string, error?: string) => void>();
  private orchestrationCursor = 0;

  private historyPage(params: Record<string, unknown>) {
    const all = ((this.historyPayload.messages as Record<string, unknown>[] | undefined) ?? []);
    const sessionKey = typeof params.sessionKey === "string" ? params.sessionKey : "test";
    const sessionId = typeof this.historyPayload.sessionId === "string"
      ? this.historyPayload.sessionId
      : `session:${sessionKey}`;
    const lineage = Object.prototype.hasOwnProperty.call(this.historyPayload, "lineage")
      ? (typeof this.historyPayload.lineage === "string" ? this.historyPayload.lineage : null)
      : `lineage:${sessionId}`;
    const seqOf = (message: Record<string, unknown>, index: number) => {
      const raw = (message.__playerOne as { seq?: unknown } | undefined)?.seq;
      return typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : index + 1;
    };
    const rows = all.map((message, index) => ({ message, seq: seqOf(message, index) }));
    const latestSeq = rows.reduce((max, row) => Math.max(max, row.seq), 0);
    const totalCount = latestSeq;
    const limit = typeof params.limit === "number" ? Math.max(1, Math.floor(params.limit)) : 50;
    const after = typeof params.after === "number" ? Math.max(0, Math.floor(params.after)) : null;
    const before = typeof params.before === "number" ? Math.max(1, Math.floor(params.before)) : null;
    const sessionChanged = typeof params.afterSessionId === "string" && params.afterSessionId !== sessionId;
    const lineageChanged = typeof params.afterLineage === "string" && params.afterLineage !== lineage;

    let selected = rows;
    if (after != null) selected = rows.filter((row) => row.seq > after).slice(0, limit);
    else if (before != null) selected = rows.filter((row) => row.seq < before).slice(-limit);
    else selected = rows.slice(-limit);

    const resetRequired = sessionChanged || lineageChanged || this.historyPayload.resetRequired === true;
    if (resetRequired) selected = [];
    const lastSelectedSeq = selected.at(-1)?.seq;
    const firstSelectedSeq = selected.at(0)?.seq;
    const hasMore = after != null
      ? (lastSelectedSeq ?? after) < latestSeq
      : this.backwardHasMoreFromListedRows
        ? firstSelectedSeq != null && rows.some((row) => row.seq < firstSelectedSeq)
        : firstSelectedSeq != null && firstSelectedSeq > 1;

    return {
      sessionId,
      messages: selected.map((row) => row.message),
      hasMore,
      oldestSeq: firstSelectedSeq ?? null,
      latestSeq,
      totalCount,
      lineage,
      throughSeq: after != null ? (lastSelectedSeq ?? after) : latestSeq,
      rev: typeof this.historyPayload.rev === "string"
        ? this.historyPayload.rev
        : JSON.stringify(all),
      resetRequired,
      ...(resetRequired
        ? {
            resetReason: sessionChanged
              ? "session_changed"
              : lineageChanged
                ? "history_rewritten"
                : (this.historyPayload.resetReason ?? "test_reset"),
          }
        : {}),
    };
  }

  private activityPayload() {
    return {
      status: this.historyPayload.status ?? null,
      activeRunId: this.historyPayload.activeRunId ?? null,
      queuedRunPending: this.historyPayload.queuedRunPending ?? false,
      autoContinuationPending: this.historyPayload.autoContinuationPending ?? null,
      sessionActivity: this.historyPayload.sessionActivity ?? {
        state: this.historyPayload.autoContinuationPending
          ? "tool_continuation"
          : this.historyPayload.queuedRunPending
            ? "queued"
            : this.historyPayload.status === "running"
              ? "running"
              : "idle",
        active: Boolean(
          this.historyPayload.autoContinuationPending ||
          this.historyPayload.queuedRunPending ||
          this.historyPayload.status === "running"
        ),
        activeRunId: this.historyPayload.activeRunId ?? null,
        autoContinuationPending: this.historyPayload.autoContinuationPending ?? null,
      },
      providerOverride: this.historyPayload.providerOverride ?? null,
      modelOverride: this.historyPayload.modelOverride ?? null,
      modelInitiatedBy: this.historyPayload.modelInitiatedBy ?? null,
      thinkingLevel: this.historyPayload.thinkingLevel ?? null,
      thinkingLevelIsOverride: this.historyPayload.thinkingLevelIsOverride ?? null,
      thinkingLevelSource: this.historyPayload.thinkingLevelSource ?? null,
      routeThinking: this.historyPayload.routeThinking ?? null,
      fastMode: this.historyPayload.fastMode ?? null,
      modelFallback: this.historyPayload.modelFallback ?? null,
      accountBilling: this.historyPayload.accountBilling ?? [],
    };
  }

  request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    this.requestObserver?.(method, params);
    switch (method) {
      case "chat.abort":
        return { ok: true, payload: { aborted: true, cancelled: true } };
      case "sessions.messages.subscribe":
        return this.targetedMessageSubscriptionsSupported
          ? { ok: true, payload: { subscribed: true } }
          : { ok: false, error: { message: "method unavailable" } };
      case "sessions.messages.open": {
        if (this.messagesOpenFails) {
          return { ok: false, error: { message: "atomic open failed" } };
        }
        if (this.messagesOpenSessionPending) {
          return {
            ok: true,
            payload: { subscribed: true, key: params.key, sessionPending: true },
          };
        }
        const history = this.historyPage({
          sessionKey: params.key,
          limit: params.limit,
        });
        const activity = this.messagesOpenActivityUnavailable ? null : this.activityPayload();
        this.messagesOpenBeforeResponse?.();
        if (this.messagesOpenGate) await this.messagesOpenGate;
        return {
          ok: true,
          payload: {
            subscribed: true,
            key: params.key,
            history,
            activity,
            watermark: {
              sessionId: history.sessionId,
              lineage: history.lineage,
              latestSeq: history.latestSeq,
              totalCount: history.totalCount,
              throughSeq: history.throughSeq,
              rev: history.rev,
            },
          },
        };
      }
      case "chat.history":
        return { ok: true, payload: this.historyPayload };
      // Production fetchHistory() (since the paged refactor) calls chat.history.page
      // for messages + chat.activity for run-state, and only falls back to the
      // legacy chat.history above when the paged call is NOT ok. Mock both off the
      // same historyPayload so tests that seed history/activity exercise the real
      // path instead of getting the empty default payload.
      case "chat.history.page": {
        if (!this.historyPageSupported) {
          return { ok: false, error: { message: "bounded pager temporarily unavailable" } };
        }
        this.historyPageRequestsInFlight += 1;
        this.maxHistoryPageRequestsInFlight = Math.max(
          this.maxHistoryPageRequestsInFlight,
          this.historyPageRequestsInFlight,
        );
        try {
          const sessionGate = typeof params.sessionKey === "string"
            ? this.historyPageGatesBySession.get(params.sessionKey)
            : undefined;
          if (sessionGate) await sessionGate;
          else if (this.historyPageGate) await this.historyPageGate;
          return { ok: true, payload: this.historyPage(params) };
        } finally {
          this.historyPageRequestsInFlight -= 1;
        }
      }
      case "chat.activity":
        if (!this.activitySupported) {
          return { ok: false, error: { message: "method unavailable" } };
        }
        if (this.activityAnswersEmpty) {
          return { ok: true, payload: null };
        }
        if (this.activityGateOnce) {
          const gate = this.activityGateOnce;
          this.activityGateOnce = null;
          const held = this.activityPayload();
          await gate;
          return { ok: true, payload: held };
        }
        return {
          ok: true,
          payload: this.activityPayload(),
        };
      case "orchestration.events.cursor":
        return { ok: true, payload: { cursor: this.orchestrationCursor } };
      case "orchestration.events.since": {
        const events = this.orchestrationEvents.splice(0).map((event) => ({
          seq: ++this.orchestrationCursor,
          scopeKey: "test",
          entityType: "session",
          createdAt: new Date().toISOString(),
          ...event,
        }));
        return { ok: true, payload: { events, nextCursor: this.orchestrationCursor } };
      }
      case "agent":
        if (this.agentGate) await this.agentGate;
        if (this.agentResponse) return this.agentResponse;
        return { ok: true, payload: { runId: "run-2" } };
      case "chat.send":
        this.chatSendRequestsInFlight += 1;
        this.maxChatSendRequestsInFlight = Math.max(
          this.maxChatSendRequestsInFlight,
          this.chatSendRequestsInFlight,
        );
        try {
          if (this.chatSendGate) await this.chatSendGate;
          return { ok: true, payload: { runId: String(params.idempotencyKey ?? "chat-send-run") } };
        } finally {
          this.chatSendRequestsInFlight -= 1;
        }
      case "chat.appendMessage": {
        const idempotencyKey = String(params.idempotencyKey ?? "voice");
        return {
          ok: true,
          payload: this.appendMessagePayloads.get(idempotencyKey) ?? {
            deliveryId: `delivery:${idempotencyKey}`,
            deliveryStatus: "queued",
          },
        };
      }
      case "chat.deliveryStatus": {
        const idempotencyKey = String(params.idempotencyKey ?? "voice");
        return {
          ok: true,
          payload: this.deliveryStatusPayloads.get(idempotencyKey) ?? {
            status: "queued",
            deliveryId: `delivery:${idempotencyKey}`,
            attempts: 0,
          },
        };
      }
      case "chat.deliveryCancel":
        return {
          ok: true,
          payload: this.deliveryCancelPayloads.get(String(params.idempotencyKey)) ?? { cancelled: true },
        };
      default:
        return { ok: true, payload: params };
    }
  });

  on(event: string, handler: (payload: unknown) => void) {
    let handlers = this.eventSubs.get(event);
    if (!handlers) {
      handlers = new Set();
      this.eventSubs.set(event, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers?.delete(handler);
    };
  }

  onStatus(handler: (status: string, error?: string) => void) {
    this.statusSubs.add(handler);
    return () => {
      this.statusSubs.delete(handler);
    };
  }

  emitStatus(status: string, error?: string) {
    for (const handler of this.statusSubs) {
      handler(status, error);
    }
  }

  emit(event: string, payload: unknown) {
    const handlers = this.eventSubs.get(event);
    if (!handlers) return;
    for (const handler of handlers) {
      handler(payload);
    }
  }
}

function createWrapper(gateway: MockGatewayClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <GatewayContext.Provider value={gateway as never}>
        {children}
      </GatewayContext.Provider>
    );
  };
}

function seedPausedQueue(
  sessionKey: string,
  messages: Array<{ id: string; text: string }>,
  pauseReason?: "transient" | "user",
) {
  window.localStorage.setItem(
    `player-one:chat-queue:${sessionKey}`,
    JSON.stringify({
      version: 1,
      paused: true,
      pauseReason,
      pending: messages.map((message) => ({ ...message, sessionKey })),
    }),
  );
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function historyRows(prefix: string, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    role: "assistant",
    content: `${prefix} ${index + 1}`,
    __playerOne: { id: `${prefix}-${index + 1}`, seq: index + 1 },
  }));
}

describe("useChatSync", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mocks.toastError.mockClear();
    mocks.toastSuccess.mockClear();
  });

  it("retires a stale hidden kickoff when another browser already completed it", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:hidden-kickoff-outbox";
    const kickoff = withHiddenKickoff("Begin onboarding.");
    window.localStorage.setItem(
      `player-one:chat-queue:${sessionKey}`,
      JSON.stringify({
        version: 1,
        paused: false,
        pending: [{
          kind: "message",
          id: "stale-browser-kickoff",
          createdAt: Date.now(),
          sessionKey,
          text: kickoff,
          suppressPreview: true,
        }],
      }),
    );
    gateway.historyPayload = {
      messages: [
        {
          role: "user",
          content: kickoff,
          __playerOne: {
            id: "durable-kickoff",
            seq: 1,
            clientMessageId: "other-browser-kickoff",
          },
        },
        {
          role: "assistant",
          content: "Welcome.",
          __playerOne: { id: "welcome", seq: 2 },
        },
      ],
      status: null,
      activeRunId: null,
    };

    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    await waitFor(() => {
      expect(window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`)).toBeNull();
    });
    expect(gateway.request.mock.calls.some(([method]) => method === "agent")).toBe(false);
    expect(JSON.stringify(result.current.messages)).toContain("Welcome.");
  });

  it("shows an idle send in the timeline while retaining its hidden durable outbox row", async () => {
    const gateway = new MockGatewayClient();
    const accepted = deferred();
    gateway.agentGate = accepted.promise;
    const sessionKey = "agent:test:aa:idle-optimistic";
    let persistedBeforeAgentRequest = false;
    gateway.requestObserver = (method, params) => {
      if (method !== "agent") return;
      const stored = JSON.parse(
        window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`) ?? "{}",
      ) as { pending?: Array<{ id?: string }> };
      persistedBeforeAgentRequest = stored.pending?.some(
        (pending) => pending.id === params.idempotencyKey,
      ) ?? false;
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    let send: Promise<void> | undefined;
    await act(async () => {
      send = result.current.sendMessage("visible before acceptance");
      await Promise.resolve();
    });

    expect(gateway.request).toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({
        message: "visible before acceptance",
        idempotencyKey: expect.any(String),
      }),
    );
    const sendCall = gateway.request.mock.calls.find(([method]) => method === "agent");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();
    expect(persistedBeforeAgentRequest).toBe(true);
    expect(result.current.queuedCount).toBe(0);
    expect(JSON.stringify(result.current.messages)).toContain("visible before acceptance");
    const storedOutbox = JSON.parse(
      window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`) ?? "{}",
    ) as { pending?: Array<{ text?: string; createdAt?: number }> };
    expect(storedOutbox.pending?.[0]).toMatchObject({
      text: "visible before acceptance",
      createdAt: expect.any(Number),
    });

    accepted.resolve();
    await act(async () => {
      await send;
    });
    expect(result.current.queuedCount).toBe(0);

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-idle-message",
        messageSeq: 1,
        message: {
          role: "user",
          content: "visible before acceptance",
          timestamp: Date.now(),
          __playerOne: {
            id: "durable-idle-message",
            seq: 1,
            clientMessageId: idempotencyKey,
          },
        },
      });
    });

    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(JSON.stringify(result.current.messages).match(/visible before acceptance/g)).toHaveLength(1);
  });

  /**
   * #837: a new chat's first turn writes its Sidekick line just before the
   * operator's own row, stamped with the same client id, and the two can reach
   * the browser in separate pushes. The Sidekick line is not the operator's
   * message: it must neither replace the preview nor acknowledge the send.
   * Taking it for the echo left one commit with no user row at all, so the
   * bubble vanished, the "Thinking" row jumped into its place, and the bubble
   * then mounted again (measured on mai and the dev UI at 60 fps, 2026-09-25).
   */
  function sidekickLinePush(sessionKey: string, clientMessageId: string, seq: number) {
    return {
      sessionKey,
      messageId: `sidekick-${seq}`,
      messageSeq: seq,
      message: {
        role: "user",
        content: "[system] [Sidekick on host: connected]",
        timestamp: Date.now(),
        playerOneSystem: {
          type: "sidekick-mode-changed",
          severity: "info",
          rollupKey: "sidekick-mode:node-1",
          data: { line: "Sidekick on host: connected" },
        },
        __playerOne: { id: `sidekick-${seq}`, seq, clientMessageId },
      },
    };
  }

  function operatorRowPush(sessionKey: string, clientMessageId: string, seq: number, text: string) {
    return {
      sessionKey,
      messageId: `operator-${seq}`,
      messageSeq: seq,
      message: {
        role: "user",
        content: text,
        timestamp: Date.now(),
        __playerOne: { id: `operator-${seq}`, seq, clientMessageId },
      },
    };
  }

  function storedPendingIds(sessionKey: string): string[] {
    const stored = JSON.parse(
      window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`) ?? "{}",
    ) as { pending?: Array<{ id?: string }> };
    return (stored.pending ?? []).map((pending) => pending.id ?? "");
  }

  it("keeps the first message's preview, and its delivery open, until its own row lands, not the turn's Sidekick line (#837)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:first-send-sidekick-line";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("first words of a new chat");
    });
    const sendCall = gateway.request.mock.calls.find(([method]) => method === "agent");
    const clientId = (sendCall?.[1] as { idempotencyKey?: string } | undefined)?.idempotencyKey ?? "";
    expect(clientId).toBeTruthy();
    expect(storedPendingIds(sessionKey)).toEqual([clientId]);
    const operatorRows = () =>
      result.current.messages.filter((message) => message.role === "user" && !message.system);

    act(() => {
      gateway.emit("session.message", sidekickLinePush(sessionKey, clientId, 1));
    });
    await waitFor(() =>
      expect(result.current.messages.some((message) => message.system?.type === "sidekick-mode-changed")).toBe(true),
    );
    // The preview is still the operator's row, and the send is not yet durable.
    expect(operatorRows()).toHaveLength(1);
    expect(operatorRows()[0]).toMatchObject({ clientId, content: "first words of a new chat" });
    expect(storedPendingIds(sessionKey)).toEqual([clientId]);

    act(() => {
      gateway.emit("session.message", operatorRowPush(sessionKey, clientId, 2, "first words of a new chat"));
    });
    // The operator's own row is the echo: it replaces the preview and retires
    // the delivery, so a send whose row never lands is still seen as unsent.
    await waitFor(() => expect(storedPendingIds(sessionKey)).toEqual([]));
    expect(operatorRows()).toHaveLength(1);
    expect(operatorRows()[0].transcriptSeqs).toEqual([2]);
    expect(JSON.stringify(result.current.messages).match(/first words of a new chat/g)).toHaveLength(1);
  });

  it("mounts the first message's bubble once when the Sidekick line and the operator's row arrive in separate pushes (#837)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:first-send-bubble-mounts";
    let bubbleMounts = 0;
    const identity = (message: AuiThreadMessageLike): AuiThreadMessageLike => message;
    let sync: ReturnType<typeof useChatSync> | undefined;

    function UserBubble() {
      useEffect(() => {
        bubbleMounts += 1;
      }, []);
      return <div data-testid="user-bubble" />;
    }
    function Chat() {
      sync = useChatSync(sessionKey, { agentId: "test" });
      const runtime = useExternalStoreRuntime({
        messages: convertToThreadMessages(sync.messages) as unknown as AuiThreadMessageLike[],
        isRunning: true,
        convertMessage: identity,
        onNew: async () => {},
      });
      return (
        <AssistantRuntimeProvider runtime={runtime}>
          <ThreadMessageList
            components={{
              UserMessage: UserBubble,
              AssistantMessage: () => <div data-testid="thinking-row" />,
              SystemMessage: () => null,
            }}
          />
        </AssistantRuntimeProvider>
      );
    }
    const settle = () => act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    render(<Chat />, { wrapper: createWrapper(gateway) });
    await waitFor(() => expect(sync?.isLoadingHistory).toBe(false));
    await act(async () => {
      await sync?.sendMessage("first words of a new chat");
    });
    await settle();
    const clientId = (gateway.request.mock.calls.find(([method]) => method === "agent")?.[1] as
      | { idempotencyKey?: string }
      | undefined)?.idempotencyKey ?? "";
    const bubble = screen.getByTestId("user-bubble");
    expect(bubbleMounts).toBe(1);

    act(() => {
      gateway.emit("session.message", sidekickLinePush(sessionKey, clientId, 1));
    });
    await settle();
    expect(screen.getByTestId("user-bubble")).toBe(bubble);

    act(() => {
      gateway.emit("session.message", operatorRowPush(sessionKey, clientId, 2, "first words of a new chat"));
    });
    await settle();
    await waitFor(() => expect(storedPendingIds(sessionKey)).toEqual([]));
    await settle();
    expect(screen.getAllByTestId("user-bubble")).toHaveLength(1);
    expect(screen.getByTestId("user-bubble")).toBe(bubble);
    expect(bubbleMounts).toBe(1);
  });

  it("recovers from a pending open when a pushed row proves the transcript is readable (#481)", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    gateway.messagesOpenSessionPending = true;
    const sessionKey = "agent:test:aa:pending-open-recovery";
    seedPausedQueue(sessionKey, [{ id: "recovery-row", text: "sent then reloaded" }]);
    beginEarlyChatOpen(gateway as never, sessionKey);
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    // A reload during the first turn: the rows are not readable yet, so the
    // snapshot is legitimately empty and the outbox row cannot reconcile.
    expect(result.current.messages).toHaveLength(0);
    await waitFor(() => expect(result.current.queuedCount).toBe(1));
    await act(async () => {
      await result.current.sendNowFromQueue("recovery-row");
    });
    expect(result.current.queuedCount).toBe(1);

    // The turn flushes. Readability follows that flush, not any elapsed time,
    // so the pushed row is the signal -- and it carries the ASSISTANT row,
    // while the user's own row (written before this tab subscribed) only comes
    // back through the sync the push triggers.
    gateway.messagesOpenSessionPending = false;
    gateway.historyPayload = {
      messages: [{
        role: "user",
        content: "sent then reloaded",
        __playerOne: { id: "durable-recovery", seq: 1, clientMessageId: "recovery-row" },
      }],
    };
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "assistant-first-flush",
        messageSeq: 2,
        message: {
          role: "assistant",
          content: "working on it",
          timestamp: Date.now(),
          __playerOne: { id: "assistant-first-flush", seq: 2 },
        },
      });
    });

    // The recovery sync brings back the user row, which retires the outbox row.
    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(JSON.stringify(result.current.messages)).toContain("sent then reloaded");
  });

  it("spends the pending-open recovery only once, however many rows arrive (#481)", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    gateway.messagesOpenSessionPending = true;
    const sessionKey = "agent:test:aa:pending-open-once";
    beginEarlyChatOpen(gateway as never, sessionKey);
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const before = gateway.request.mock.calls.length;

    // A burst of pushes must not stack fetches: the flag is cleared before the
    // sync is issued, so this cannot become a request loop.
    act(() => {
      for (let i = 2; i <= 6; i += 1) {
        gateway.emit("session.message", {
          sessionKey,
          messageId: `burst-${i}`,
          messageSeq: i,
          message: {
            role: "assistant",
            content: `chunk ${i}`,
            timestamp: Date.now(),
            __playerOne: { id: `burst-${i}`, seq: i },
          },
        });
      }
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    // One recovery sync, not five.
    const historyCalls = gateway.request.mock.calls
      .slice(before)
      .filter(([method]) => method === "sessions.messages.open" || method === "chat.history.page");
    expect(historyCalls.length).toBeLessThanOrEqual(2);
  });

  it("explains an unknown-agent rejection on the queue row itself (#477)", async () => {
    const gateway = new MockGatewayClient();
    gateway.agentResponse = {
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: 'invalid agent params: unknown agent id "ghost"',
      },
    };
    const sessionKey = "agent:ghost:aa:unknown-agent-dead-end";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "ghost" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("hello ghost");
    });

    // A rejection no retry can fix must not present as a bare "Message not
    // sent. Kept in queue." -- the row itself carries the reason.
    await waitFor(() => expect(result.current.queuedCount).toBe(1));
    expect(result.current.isQueuePaused).toBe(true);
    const issue =
      "This chat’s agent no longer exists, so the message can’t be delivered. Remove it from the queue, or start a new chat with an existing agent.";
    const row = result.current.queuedMessages[0];
    expect(row?.kind === "message" ? row.deliveryIssue : undefined).toBe(issue);
    expect(mocks.toastError).toHaveBeenCalledWith(issue);
  });

  it("puts the runtime's refusal of a send on the row word for word and waits for the person (T-5c0e7f3a91d2)", async () => {
    const gateway = new MockGatewayClient();
    const refusal =
      "Antigravity CLI could not be started for this chat: agy-pc may change only its folder, and Antigravity CLI has no sandbox on host.example.com (2) that could hold it to its folder, so it was not started there.";
    gateway.agentResponse = { ok: false, error: { code: "INVALID_REQUEST", message: refusal } };
    const sessionKey = "agent:agy-pc:aa:harness-refused";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "agy-pc" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("hello agy");
    });

    await waitFor(() => expect(result.current.queuedCount).toBe(1));
    expect(result.current.isQueuePaused).toBe(true);
    const row = result.current.queuedMessages[0];
    expect(row?.kind === "message" ? row.deliveryIssue : undefined).toBe(refusal);
    expect(mocks.toastError).toHaveBeenCalledWith(refusal);
    expect(mocks.toastError).not.toHaveBeenCalledWith("Message not sent. Kept in queue.");
    // Nothing sends it again by itself: one attempt, then it waits for Remove, Edit or Resume.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(gateway.request.mock.calls.filter(([method]) => method === "agent")).toHaveLength(1);

    // Remove still takes it out of the queue.
    await act(async () => {
      result.current.removeQueuedMessage(row!.id);
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.queuedCount).toBe(0));
  });

  it("keeps a refusal that can clear by itself (another instance did not answer) off the row", async () => {
    const gateway = new MockGatewayClient();
    gateway.agentResponse = {
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: '"peer-agent" runs on another instance that did not answer.',
        details: { reason: "peer_unreachable" },
      },
    };
    const sessionKey = "agent:test:aa:peer-unreachable";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("hello peer");
    });

    await waitFor(() => expect(result.current.queuedCount).toBe(1));
    const row = result.current.queuedMessages[0];
    expect(row?.kind === "message" ? row.deliveryIssue : undefined).toBeUndefined();
  });

  it("still treats a send that timed out as passing: no issue on the row, and it resumes by itself", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:send-timeout-transient";
    gateway.requestObserver = (method) => {
      if (method === "agent") throw new GatewayRequestError("Request timed out", "timeout");
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("slow network");
    });

    await waitFor(() => expect(result.current.queuedCount).toBe(1));
    const row = result.current.queuedMessages[0];
    expect(row?.kind === "message" ? row.deliveryIssue : "").not.toBe("Request timed out");
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("does not start transport when the browser outbox cannot be saved", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:outbox-write-failure";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const storageWrite = vi.spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("storage full");
      });

    try {
      await act(async () => {
        await result.current.sendMessage("keep this visible");
      });

      expect(gateway.request.mock.calls.some(([method]) => method === "agent")).toBe(false);
      expect(result.current.queuedCount).toBe(1);
      expect(result.current.isQueuePaused).toBe(true);
      expect(JSON.stringify(result.current.queuedMessages)).toContain("keep this visible");
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Couldn’t save this message safely. It’s still in Delivery and hasn’t been sent.",
      );
    } finally {
      storageWrite.mockRestore();
    }
  });

  it("rejects a voice hand-off before hiding the recorder when its outbox claim cannot be saved", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:voice-outbox-write-failure";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const storageWrite = vi.spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("storage full");
      });
    let failure: unknown;

    try {
      await act(async () => {
        try {
          await result.current.sendMessage(
            "",
            undefined,
            [{
              mimeType: "audio/webm",
              fileName: "voice.webm",
              size: 5,
              localVoiceJobId: "voice-job-not-handed-off",
              origin: "voice-recorder",
            }],
            "Voice note",
            { requireDurableOutbox: true },
          );
        } catch (error) {
          failure = error;
        }
      });

      expect(failure).toEqual(expect.objectContaining({
        message: expect.stringContaining("still available in the recorder"),
      }));
      expect(result.current.queuedCount).toBe(0);
      expect(gateway.request.mock.calls.some(([method]) => method === "agent")).toBe(false);
      expect(gateway.request.mock.calls.some(([method]) => method === "chat.appendMessage"))
        .toBe(false);
    } finally {
      storageWrite.mockRestore();
    }
  });

  it("persists a voice hand-off before accepting it while the runtime is disconnected", async () => {
    const gateway = new MockGatewayClient();
    gateway.status = "disconnected";
    const sessionKey = "agent:test:aa:voice-outbox-disconnected";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await act(async () => {
      await result.current.sendMessage(
        "",
        undefined,
        [{
          mimeType: "audio/webm",
          fileName: "voice.webm",
          size: 5,
          localVoiceJobId: "voice-job-disconnected",
          origin: "voice-recorder",
        }],
        "Voice note",
        { requireDurableOutbox: true },
      );
    });

    expect(JSON.parse(
      window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`) ?? "{}",
    )).toMatchObject({
      pending: [{
        attachments: [{ localVoiceJobId: "voice-job-disconnected" }],
      }],
    });
    expect(result.current.queuedCount).toBe(1);
    expect(gateway.request.mock.calls.some(([method]) => method === "chat.appendMessage"))
      .toBe(false);
  });

  it("keeps an idle send at its turn boundary while initial history settles", async () => {
    const gateway = new MockGatewayClient();
    const historyReady = deferred();
    gateway.historyPageGate = historyReady.promise;
    const sessionKey = "agent:test:aa:send-during-initial-history";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await act(async () => {
      await result.current.sendMessage("new user turn");
    });
    const sendCall = gateway.request.mock.calls.find(([method]) => method === "agent");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();
    expect(result.current.messages.map((message) => message.role)).toEqual(["user"]);
    expect(result.current.queuedCount).toBe(0);

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "new-reply",
        messageSeq: 3,
        message: {
          role: "assistant",
          content: "new reply",
          __playerOne: { id: "new-reply", seq: 3 },
        },
      });
    });
    expect(result.current.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
    ]);

    gateway.historyPayload.messages = [{
      role: "assistant",
      content: "earlier reply",
      __playerOne: { id: "earlier-reply", seq: 1 },
    }];
    historyReady.resolve();

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    expect(result.current.messages.map((message) => message.role)).toEqual([
      "assistant",
      "user",
      "assistant",
    ]);

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "new-user-turn",
        messageSeq: 2,
        message: {
          role: "user",
          content: "new user turn",
          __playerOne: {
            id: "new-user-turn",
            seq: 2,
            clientMessageId: idempotencyKey,
          },
        },
      });
    });

    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(result.current.messages.map((message) => message.role)).toEqual([
      "assistant",
      "user",
      "assistant",
    ]);
    expect(JSON.stringify(result.current.messages).match(/new user turn/g)).toHaveLength(1);
  });

  it("keeps an optimistic user turn before an assistant-first durable flush", async () => {
    const gateway = new MockGatewayClient();
    gateway.historyPayload.messages = [{
      role: "assistant",
      content: "earlier reply",
      __playerOne: { id: "earlier-reply", seq: 1 },
    }];
    const sessionKey = "agent:test:aa:assistant-first-flush";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("new user turn");
    });
    const sendCall = gateway.request.mock.calls.find(([method]) => method === "agent");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "new-reply",
        message: {
          role: "assistant",
          content: "new reply",
        },
      });
    });
    expect(result.current.messages.map((message) => message.role)).toEqual([
      "assistant",
      "user",
    ]);

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-2",
        stream: "assistant",
        data: { text: "new reply", delta: "new reply" },
      });
    });
    await waitFor(() => {
      expect(result.current.messages.map((message) => message.role)).toEqual([
        "assistant",
        "user",
        "assistant",
      ]);
    });

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "new-reply",
        messageSeq: 3,
        message: {
          role: "assistant",
          content: "new reply",
          timestamp: Date.now(),
          __playerOne: { id: "new-reply", seq: 3 },
        },
      });
    });

    expect(result.current.messages.map((message) => message.role)).toEqual([
      "assistant",
      "user",
      "assistant",
    ]);
    expect(JSON.stringify(result.current.messages).match(/new user turn/g)).toHaveLength(1);

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "new-user-turn",
        messageSeq: 2,
        message: {
          role: "user",
          content: "new user turn",
          timestamp: Date.now(),
          __playerOne: {
            id: "new-user-turn",
            seq: 2,
            clientMessageId: idempotencyKey,
          },
        },
      });
    });

    await waitFor(() => {
      expect(JSON.stringify(result.current.messages).match(/new user turn/g)).toHaveLength(1);
    });
    expect(result.current.messages.map((message) => message.role)).toEqual([
      "assistant",
      "user",
      "assistant",
    ]);
    expect(result.current.queuedCount).toBe(0);
  });

  it("does not retire a repeated-text preview without its stable client ID", async () => {
    const gateway = new MockGatewayClient();
    gateway.historyPayload.messages = [
      {
        role: "user",
        content: "hello",
        __playerOne: { id: "old-user", seq: 1 },
      },
      {
        role: "assistant",
        content: "old reply",
        __playerOne: { id: "old-reply", seq: 2 },
      },
    ];
    const sessionKey = "agent:test:aa:repeated-text-preview";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("hello");
    });
    const sendCall = gateway.request.mock.calls.find(([method]) => method === "agent");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();
    expect(JSON.stringify(result.current.messages).match(/hello/g)).toHaveLength(2);

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "old-user",
        messageSeq: 1,
        message: {
          role: "user",
          content: "hello",
          __playerOne: { id: "old-user", seq: 1 },
        },
      });
      gateway.emit("session.message", {
        sessionKey,
        messageId: "new-reply",
        messageSeq: 4,
        message: {
          role: "assistant",
          content: "new reply",
          __playerOne: { id: "new-reply", seq: 4 },
        },
      });
    });

    expect(result.current.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(JSON.stringify(result.current.messages).match(/hello/g)).toHaveLength(2);

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "new-user",
        messageSeq: 3,
        message: {
          role: "user",
          content: "hello",
          __playerOne: {
            id: "new-user",
            seq: 3,
            clientMessageId: idempotencyKey,
          },
        },
      });
    });

    await waitFor(() => {
      expect(JSON.stringify(result.current.messages).match(/hello/g)).toHaveLength(2);
    });
    expect(result.current.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(result.current.queuedCount).toBe(0);
  });

  it("reorders a legacy unsequenced row when cursor repair supplies its sequence", async () => {
    const gateway = new MockGatewayClient();
    gateway.historyPayload.messages = [
      {
        role: "assistant",
        content: "first",
        __playerOne: { id: "first", seq: 1 },
      },
      {
        role: "assistant",
        content: "third",
        __playerOne: { id: "third", seq: 3 },
      },
      {
        role: "user",
        content: "second",
        __playerOne: { id: "second" },
      },
    ];
    const sessionKey = "agent:test:aa:sequence-promotion";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    expect(result.current.messages.map((message) => message.role)).toEqual([
      "assistant",
      "assistant",
      "user",
    ]);

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "second",
        messageSeq: 2,
        message: {
          role: "user",
          content: "second",
          __playerOne: { id: "second", seq: 2 },
        },
      });
    });

    expect(result.current.messages.map((message) => message.role)).toEqual([
      "assistant",
      "user",
      "assistant",
    ]);
    expect(result.current.messages.map((message) => message.content)).toEqual([
      "first",
      "second",
      "third",
    ]);
  });

  it("does not let an unsequenced replay downgrade a sequenced row", async () => {
    const gateway = new MockGatewayClient();
    gateway.historyPayload.messages = [
      {
        role: "assistant",
        content: "first",
        __playerOne: { id: "first", seq: 1 },
      },
      {
        role: "user",
        content: "authoritative",
        __playerOne: { id: "stable-user", seq: 2 },
      },
      {
        role: "assistant",
        content: "third",
        __playerOne: { id: "third", seq: 3 },
      },
    ];
    const sessionKey = "agent:test:aa:no-sequence-downgrade";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "stable-user",
        message: {
          role: "user",
          content: "stale replay",
          __playerOne: { id: "stable-user" },
        },
      });
    });

    expect(result.current.messages.map((message) => message.content)).toEqual([
      "first",
      "authoritative",
      "third",
    ]);
  });

  it("keeps a browser-side agent failure in the queue and shows a toast", async () => {
    const gateway = new MockGatewayClient();
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent") throw new Error("Not connected");
      return originalRequest(method, params);
    });
    const sessionKey = "agent:test:aa:browser-agent-failure";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await act(async () => {
      await result.current.sendMessage("keep this message");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(result.current.isQueuePaused).toBe(true);
    expect(JSON.stringify(result.current.queuedMessages)).toContain("keep this message");
    expect(JSON.stringify(result.current.messages)).not.toContain("**Error:**");
    expect(mocks.toastError).toHaveBeenCalledWith("Not connected. Message kept in queue.");
    expect(gateway.request).not.toHaveBeenCalledWith(
      "chat.reportClientFailure",
      expect.anything(),
    );
  });

  it("keeps a failed slash command in the queue and shows a toast", async () => {
    const gateway = new MockGatewayClient();
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "chat.send") throw new Error("Runtime connection closed");
      return originalRequest(method, params);
    });
    const sessionKey = "agent:test:aa:browser-command-failure";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await act(async () => {
      await result.current.sendMessage("/status");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(result.current.isQueuePaused).toBe(true);
    expect(JSON.stringify(result.current.queuedMessages)).toContain("/status");
    expect(mocks.toastError).toHaveBeenCalledWith("Not connected. Message kept in queue.");
  });

  it("keeps a slash command when a successful response has no run id", async () => {
    const gateway = new MockGatewayClient();
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "chat.send") return { ok: true, payload: {} };
      return originalRequest(method, params);
    });
    const sessionKey = "agent:test:aa:browser-command-missing-run-id";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await act(async () => {
      await result.current.sendMessage("/status");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(result.current.isQueuePaused).toBe(true);
    expect(JSON.stringify(result.current.queuedMessages)).toContain("/status");
    expect(mocks.toastError).toHaveBeenCalledWith("Invalid response. Message kept in queue.");
  });

  it("settles a slash command immediately when the server emits an error", async () => {
    const gateway = new MockGatewayClient();
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "chat.send") {
        return { ok: true, payload: { runId: "failed-command-run" } };
      }
      return originalRequest(method, params);
    });
    const sessionKey = "agent:test:aa:server-command-failure";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    let send: Promise<void> | undefined;
    act(() => {
      send = result.current.sendMessage("/compact");
    });
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ message: "/compact" }),
      ),
    );

    act(() => {
      gateway.emit("chat", {
        sessionKey,
        runId: "failed-command-run",
        state: "error",
      });
    });
    await act(async () => {
      await send;
    });

    expect(result.current.isRunning).toBe(false);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("keeps a failed mid-run steer in the queue and shows a toast", async () => {
    const gateway = new MockGatewayClient();
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "chat.send") throw new Error("Request timed out");
      return originalRequest(method, params);
    });
    const sessionKey = "agent:test:aa:browser-steer-failure";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "active-run",
      });
    });
    await act(async () => {
      await result.current.sendMessage("mid-run update");
    });

    await waitFor(() => expect(result.current.queuedCount).toBe(1));
    expect(result.current.isQueuePaused).toBe(true);
    expect(JSON.stringify(result.current.queuedMessages)).toContain("mid-run update");
    expect(mocks.toastError).toHaveBeenCalledWith("Request timed out. Message kept in queue.");
  });

  it("keeps a mid-run steer when a successful response has no run id", async () => {
    const gateway = new MockGatewayClient();
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "chat.send") return { ok: true, payload: {} };
      return originalRequest(method, params);
    });
    const sessionKey = "agent:test:aa:browser-steer-missing-run-id";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "active-run",
      });
    });
    await act(async () => {
      await result.current.sendMessage("mid-run update");
    });

    await waitFor(() => expect(result.current.isQueuePaused).toBe(true));
    expect(result.current.queuedCount).toBe(1);
    expect(JSON.stringify(result.current.queuedMessages)).toContain("mid-run update");
    expect(mocks.toastError).toHaveBeenCalledWith("Invalid response. Message kept in queue.");
  });

  // The transcript-corrupt card's "Start a new chat" resets the chat through
  // `sessions.reset` (there is no typed `/reset`). No run starts, so the reset's
  // own `sessions.changed` is what brings the fresh transcript in.
  it("reloads the chat when its session is reset, and not on an ordinary patch", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:reset-reload";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const historyCallsSince = (from: number) =>
      gateway.request.mock.calls
        .slice(from)
        .filter(([method]) => method === "sessions.messages.open" || method === "chat.history.page").length;

    const beforePatch = gateway.request.mock.calls.length;
    act(() => {
      gateway.emit("sessions.changed", { sessionKey, reason: "patch" });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(historyCallsSince(beforePatch)).toBe(0);

    const beforeReset = gateway.request.mock.calls.length;
    act(() => {
      gateway.emit("sessions.changed", { sessionKey, reason: "reset" });
    });
    await waitFor(() => expect(historyCallsSince(beforeReset)).toBeGreaterThanOrEqual(1));
  });

  it("keeps a failed Queue Send now message in the queue and shows a toast", async () => {
    const gateway = new MockGatewayClient();
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent") throw new Error("Disconnected");
      return originalRequest(method, params);
    });
    const sessionKey = "agent:test:aa:browser-send-now-failure";
    seedPausedQueue(sessionKey, [{ id: "send-now-id", text: "send this now" }]);
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => expect(result.current.queuedCount).toBe(1));
    await act(async () => {
      await result.current.sendNowFromQueue("send-now-id");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(result.current.isQueuePaused).toBe(true);
    expect(JSON.stringify(result.current.queuedMessages)).toContain("send this now");
    expect(mocks.toastError).toHaveBeenCalledWith("Not connected. Message kept in queue.");
  });

  it("keeps Queue Send now delivering until its sequenced row arrives", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:browser-send-now-durable";
    seedPausedQueue(sessionKey, [{ id: "send-now-durable-id", text: "send this safely" }]);
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => expect(result.current.queuedCount).toBe(1));
    await act(async () => {
      await result.current.sendNowFromQueue("send-now-durable-id");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(result.current.queuedMessages[0]?.status).toBe("delivering");
    expect(JSON.stringify(result.current.messages)).not.toContain("send this safely");
    expect(window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`))
      .toContain("send this safely");

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-2",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-2",
        stream: "assistant",
        data: {
          text: "reply survives acknowledgement",
          delta: "reply survives acknowledgement",
        },
      });
    });
    await waitFor(() => {
      expect(JSON.stringify(result.current.messages))
        .toContain("reply survives acknowledgement");
    });

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-send-now-message",
        messageSeq: 1,
        message: {
          role: "user",
          content: "send this safely",
          timestamp: Date.now(),
          __playerOne: {
            id: "durable-send-now-message",
            seq: 1,
            clientMessageId: "send-now-durable-id",
          },
        },
      });
    });

    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(JSON.stringify(result.current.messages).match(/send this safely/g)).toHaveLength(1);
    expect(JSON.stringify(result.current.messages)).toContain("reply survives acknowledgement");
  });

  it("uses a persisted server rejection without a client toast", async () => {
    const gateway = new MockGatewayClient();
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent") {
        return {
          ok: false,
          error: {
            message: "runtime persisted failure",
            details: { chatFailurePersisted: true },
          },
        };
      }
      return originalRequest(method, params);
    });
    const sessionKey = "agent:test:aa:persisted-server-rejection";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await act(async () => {
      await result.current.sendMessage("server rejected this");
    });

    const sendCall = gateway.request.mock.calls.find(([method]) => method === "agent");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();
    expect(result.current.queuedCount).toBe(0);
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(JSON.stringify(result.current.messages)).not.toContain("**Error:**");
    expect(JSON.stringify(result.current.messages)).toContain("server rejected this");

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-rejected-message",
        messageSeq: 1,
        message: {
          role: "user",
          content: "server rejected this",
          timestamp: Date.now(),
          __playerOne: {
            id: "durable-rejected-message",
            seq: 1,
            clientMessageId: idempotencyKey,
          },
        },
      });
    });
    await waitFor(() => expect(result.current.queuedCount).toBe(0));
  });

  it("restores an oversized rejected turn to the composer callback", async () => {
    const gateway = new MockGatewayClient();
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent") {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "Inline user text is too large.",
            details: {
              inlineUserTurnRejected: true,
              code: "inline_user_turn_rejected",
              attemptedBytes: 30_721,
              limitBytes: 30_720,
            },
          },
        };
      }
      return originalRequest(method, params);
    });
    const sessionKey = "agent:test:aa:inline-turn-rejected";
    const onInlineUserTurnRejected = vi.fn();
    const { result } = renderHook(
      () =>
        useChatSync(sessionKey, {
          agentId: "test",
          onInlineUserTurnRejected,
        }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("restore this exact draft");
    });

    expect(onInlineUserTurnRejected).toHaveBeenCalledOnce();
    expect(onInlineUserTurnRejected).toHaveBeenCalledWith("restore this exact draft");
    expect(result.current.queuedCount).toBe(0);
    expect(result.current.isQueuePaused).toBe(false);
    expect(JSON.stringify(result.current.messages)).not.toContain("restore this exact draft");
    expect(mocks.toastError).not.toHaveBeenCalled();
    const stored = window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`);
    expect(stored === null || JSON.parse(stored).pending?.length === 0).toBe(true);
  });

  it("takes a stop typed as a message as a stop, not a failed send to put back", async () => {
    // Protocol test 4 follow-up: an `agent` message to a running session now
    // joins its turn, so a typed "stop" stops it; the runtime answers with the
    // runs it stopped and no run of its own.
    const gateway = new MockGatewayClient();
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent") {
        return { ok: true, payload: { ok: true, aborted: true, runIds: ["run-stopped"] } };
      }
      return originalRequest(method, params);
    });
    const sessionKey = "agent:test:aa:typed-stop";
    const { result } = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), {
      wrapper: createWrapper(gateway),
    });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("stop");
    });

    expect(result.current.queuedCount).toBe(0);
    expect(result.current.isQueuePaused).toBe(false);
    expect(result.current.isRunning).toBe(false);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("keeps attachments recoverable when an oversized turn is rejected", async () => {
    const gateway = new MockGatewayClient();
    const originalRequest = gateway.request.getMockImplementation()!;
    // The rejection must be survivable on either transport: an image message
    // now travels as a reference through chat.appendMessage.
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent" || method === "chat.appendMessage") {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "Inline user text is too large.",
            details: {
              inlineUserTurnRejected: true,
              code: "inline_user_turn_rejected",
              attemptedBytes: 30_721,
              limitBytes: 30_720,
            },
          },
        };
      }
      return originalRequest(method, params);
    });
    const sessionKey = "agent:test:aa:inline-turn-attachment-rejected";
    const onInlineUserTurnRejected = vi.fn();
    const { result } = renderHook(
      () =>
        useChatSync(sessionKey, {
          agentId: "test",
          onInlineUserTurnRejected,
        }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("edit this retained draft", undefined, [
        {
          mimeType: "image/png",
          fileName: "retained-image.png",
          workspaceId: "workspace-1",
          path: "uploads/retained-image.png",
          size: 42,
          url: "https://localhost/files/retained-image.png",
        },
      ]);
    });

    expect(onInlineUserTurnRejected).not.toHaveBeenCalled();
    expect(result.current.queuedCount).toBe(1);
    expect(result.current.isQueuePaused).toBe(true);
    expect(JSON.stringify(result.current.queuedMessages)).toContain("retained-image.png");
    expect(JSON.stringify(result.current.queuedMessages)).toContain("edit this retained draft");
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("parks a late oversized rejection under its origin chat after navigation", async () => {
    const gateway = new MockGatewayClient();
    const rejectionGate = deferred();
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent") {
        await rejectionGate.promise;
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "Inline user text is too large.",
            details: {
              inlineUserTurnRejected: true,
              code: "inline_user_turn_rejected",
              attemptedBytes: 30_721,
              limitBytes: 30_720,
            },
          },
        };
      }
      return originalRequest(method, params);
    });
    const chatA = "agent:test:aa:inline-rejection-origin-a";
    const chatB = "agent:test:aa:inline-rejection-current-b";
    const onInlineUserTurnRejected = vi.fn();
    const { result, rerender } = renderHook(
      ({ sessionKey }: { sessionKey: string }) =>
        useChatSync(sessionKey, {
          agentId: "test",
          onInlineUserTurnRejected,
        }),
      { wrapper: createWrapper(gateway), initialProps: { sessionKey: chatA } },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    let send: Promise<void> | undefined;
    await act(async () => {
      send = result.current.sendMessage("private oversized text from chat A");
      await Promise.resolve();
    });
    rerender({ sessionKey: chatB });
    await act(async () => {
      rejectionGate.resolve();
      await send;
    });

    expect(onInlineUserTurnRejected).not.toHaveBeenCalled();
    const storedA = window.localStorage.getItem(`player-one:chat-queue:${chatA}`) ?? "";
    const storedB = window.localStorage.getItem(`player-one:chat-queue:${chatB}`) ?? "";
    expect(storedA).toContain("private oversized text from chat A");
    expect(JSON.parse(storedA)).toMatchObject({ paused: true });
    expect(storedB).not.toContain("private oversized text from chat A");
  });

  it("parks an unpersisted server rejection and shows a local toast", async () => {
    const gateway = new MockGatewayClient();
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent") {
        return {
          ok: false,
          error: {
            message: "request rejected and transcript unavailable",
            details: { chatFailurePersisted: false },
          },
        };
      }
      return originalRequest(method, params);
    });
    const sessionKey = "agent:test:aa:unpersisted-server-rejection";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await act(async () => {
      await result.current.sendMessage("keep this queued");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(result.current.isQueuePaused).toBe(true);
    expect(JSON.stringify(result.current.queuedMessages)).toContain("keep this queued");
    expect(mocks.toastError).toHaveBeenCalledWith("Message not sent. Kept in queue.");
  });

  it("keeps a routed follow-up delivering until its durable row arrives", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-1";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "run-1",
      });
    });

    expect(result.current.isRunning).toBe(true);

    await act(async () => {
      await result.current.sendMessage("follow up");
    });

    // Mid-run the message is steered into the RUNNING turn via chat.send --
    // never a fresh `agent` run -- and the row stays visible as delivering
    // until the runtime publishes the durable transcript row.
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ message: expect.stringContaining("follow up") }),
      );
    });
    expect(result.current.queuedCount).toBe(1);
    expect(result.current.queuedMessages[0]?.status).toBe("delivering");
    expect(gateway.request).not.toHaveBeenCalledWith("chat.abort", expect.anything());
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("follow up") }),
    );

    // The routing event can arrive before a natural-end fallback is persisted,
    // so it must not claim durable delivery by itself.
    const sendCall = gateway.request.mock.calls.find(([method]) => method === "chat.send");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();
    act(() => {
      gateway.emit("chat", { runId: idempotencyKey, sessionKey, state: "steered" });
    });
    expect(result.current.queuedCount).toBe(1);
    expect(result.current.queuedMessages[0]?.status).toBe("delivering");

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-follow-up",
        messageSeq: 1,
        message: {
          role: "user",
          content: "follow up",
          timestamp: Date.now(),
          __playerOne: {
            id: "durable-follow-up",
            seq: 1,
            clientMessageId: idempotencyKey,
          },
        },
      });
    });
    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("follow up") }),
    );
  });

  it("retries a disconnected idle send on reconnect with the same idempotency key", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:queue-reconnect";
    seedPausedQueue(sessionKey, [{ id: "reconnect-message", text: "send after reconnect" }]);
    gateway.requestObserver = (method) => {
      if (method === "agent") throw new GatewayRequestError("Not connected", "not_connected");
    };
    const { result } = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), {
      wrapper: createWrapper(gateway),
    });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    act(() => result.current.resumeQueue());
    const sends = () => gateway.request.mock.calls.filter(([method]) => method === "agent");
    await waitFor(() => {
      expect(sends()).toHaveLength(1);
      expect(result.current.isQueuePaused).toBe(true);
    });

    gateway.requestObserver = null;
    act(() => gateway.emitStatus("connected"));
    await waitFor(() => {
      expect(result.current.isQueuePaused).toBe(false);
      expect(sends().map(([, params]) => params?.idempotencyKey))
        .toEqual(["reconnect-message", "reconnect-message"]);
    });
  });

  it("keeps Stop's queue pause on reconnect and stores it as the person's pause", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:queue-stop-reconnect";
    const { result } = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), {
      wrapper: createWrapper(gateway),
    });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    act(() => gateway.emit("sessions.changed", { sessionKey, phase: "start", runId: "stop-run" }));
    await act(async () => {
      await result.current.sendMessage("keep stopped");
      await result.current.cancelRun();
    });
    gateway.request.mockClear();
    await act(async () => gateway.emitStatus("connected"));

    expect(result.current.isQueuePaused).toBe(true);
    expect(result.current.queuedCount).toBe(1);
    expect(gateway.request.mock.calls.some(([method]) => method === "agent" || method === "chat.send"))
      .toBe(false);
    expect(JSON.parse(window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`) ?? "{}"))
      .toMatchObject({ paused: true, pauseReason: "user" });
  });

  it("restores a reconnecting queue ready to send and keeps a stored Stop pause", async () => {
    const reconnectKey = "agent:test:aa:queue-restore-reconnect";
    const stopKey = "agent:test:aa:queue-restore-stop";
    seedPausedQueue(reconnectKey, [{ id: "restored-send", text: "reconnecting row" }], "transient");
    seedPausedQueue(stopKey, [{ id: "stopped-send", text: "stopped row" }], "user");
    const reconnectGateway = new MockGatewayClient();
    const stoppedGateway = new MockGatewayClient();
    const reconnecting = renderHook(() => useChatSync(reconnectKey, { agentId: "test" }), {
      wrapper: createWrapper(reconnectGateway),
    });
    const stopped = renderHook(() => useChatSync(stopKey, { agentId: "test" }), {
      wrapper: createWrapper(stoppedGateway),
    });

    await waitFor(() => {
      expect(reconnecting.result.current.isQueuePaused).toBe(false);
      expect(reconnectGateway.request).toHaveBeenCalledWith("agent", expect.objectContaining({
        idempotencyKey: "restored-send",
      }));
      expect(stopped.result.current.isLoadingHistory).toBe(false);
    });
    expect(stopped.result.current.isQueuePaused).toBe(true);
    expect(stopped.result.current.queuedCount).toBe(1);
    expect(stoppedGateway.request).not.toHaveBeenCalledWith("agent", expect.anything());
  });

  it.each(["ok", "timeout"] as const)(
    "reconciles an unconfirmed steer without overtaking it when agent.wait returns %s",
    async (status) => {
      const gateway = new MockGatewayClient();
      const sessionKey = `agent:test:aa:unconfirmed-steer-${status}`;
      const originalRequest = gateway.request.getMockImplementation()!;
      gateway.request.mockImplementation(async (method, params) => {
        if (method === "agent.wait") {
          return { ok: true, payload: { status, waitExpired: status === "timeout" } };
        }
        if (method === "chat.send") {
          return { ok: true, payload: { runId: params?.idempotencyKey, status: "started" } };
        }
        return originalRequest(method, params);
      });
      const { result, unmount } = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), {
        wrapper: createWrapper(gateway),
      });
      await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
      vi.useFakeTimers();
      try {
        act(() => gateway.emit("sessions.changed", { sessionKey, phase: "start", runId: "steer-run" }));
        await act(async () => result.current.sendMessage("unconfirmed first"));
        const firstId = result.current.queuedMessages[0]?.id;
        expect(result.current.queuedMessages[0]?.status).toBe("delivering");
        await act(async () => {
          gateway.emit("sessions.changed", { sessionKey, phase: "end", runId: "steer-run" });
        });
        expect(result.current.isRunning).toBe(false);
        await act(async () => result.current.sendMessage("waiting second"));
        const agentSends = () => gateway.request.mock.calls.filter(([method]) => method === "agent");
        expect(agentSends()).toHaveLength(0);

        const resend = deferred();
        gateway.agentGate = resend.promise;
        await act(async () => vi.advanceTimersByTimeAsync(status === "ok" ? 8_100 : 65_000));
        expect(gateway.request).toHaveBeenCalledWith("agent.wait", { runId: firstId, timeoutMs: 0 });

        if (status === "timeout") {
          expect(agentSends()).toHaveLength(0);
          expect(result.current.isQueuePaused).toBe(true);
          expect(result.current.queuedMessages).toHaveLength(2);
          expect(result.current.queuedMessages[0]).toMatchObject({
            id: firstId,
            deliveryIssue: expect.stringMatching(/never confirmed.*Resume/i),
          });
          expect(JSON.stringify(result.current.queuedMessages[1])).toContain("waiting second");
          expect(result.current.queuedMessages[0]?.status).toBeUndefined();
          gateway.agentGate = null;
          await act(async () => {
            result.current.resumeQueue();
            await vi.advanceTimersByTimeAsync(10);
          });
          expect(agentSends()).toHaveLength(1);
          expect(agentSends()[0]?.[1]).toMatchObject({ message: "unconfirmed first" });
          expect(agentSends()[0]?.[1]?.idempotencyKey).toEqual(expect.any(String));
          expect(agentSends()[0]?.[1]?.idempotencyKey).not.toBe(firstId);
          return;
        }

        expect(agentSends()).toHaveLength(1);
        const retryId = agentSends()[0]?.[1]?.idempotencyKey;
        expect(retryId).toEqual(expect.any(String));
        expect(retryId).not.toBe(firstId);
        expect(agentSends()[0]?.[1]?.message).toBe("unconfirmed first");
        expect(result.current.queuedMessages[0]).toMatchObject({
          id: firstId,
          deliveryIssue: expect.stringMatching(/not confirmed.*sent again/i),
        });
        await act(async () => {
          gateway.emit("session.message", {
            sessionKey,
            messageId: "retried-message",
            messageSeq: 1,
            message: {
              role: "user",
              content: "unconfirmed first",
              __playerOne: { id: "retried-message", seq: 1, clientMessageId: retryId },
            },
          });
          resend.resolve();
        });
        expect(result.current.queuedMessages.some((message) => message.id === firstId)).toBe(false);
        const sends = gateway.request.mock.calls.filter(([method]) => method === "agent" || method === "chat.send");
        expect(sends.map(([, params]) => params?.message))
          .toEqual(["unconfirmed first", "unconfirmed first", "waiting second"]);
      } finally {
        unmount();
        vi.useRealTimers();
      }
    },
  );

  it("holds a message for the person when its resend is not confirmed either, rather than send it a third time", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:unconfirmed-resend";
    window.localStorage.setItem(
      `player-one:chat-queue:${sessionKey}`,
      JSON.stringify({
        version: 1,
        paused: true,
        pauseReason: "user",
        pending: [{
          kind: "message",
          id: "resent-once",
          createdAt: Date.now(),
          sessionKey,
          text: "already sent again",
          serverAttemptId: "second-attempt",
          deliveryIssue: DELIVERY_RETRY_ISSUE,
        }],
      }),
    );
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent.wait") return { ok: true, payload: { status: "ok", waitExpired: false } };
      return originalRequest(method, params);
    });
    const { result, unmount } = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), {
      wrapper: createWrapper(gateway),
    });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    expect(result.current.queuePauseReason).toBe("user");
    vi.useFakeTimers();
    try {
      const agentSends = () => gateway.request.mock.calls.filter(([method]) => method === "agent");
      await act(async () => {
        result.current.resumeQueue();
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(agentSends()).toHaveLength(1);
      expect(agentSends()[0]?.[1]?.idempotencyKey).toBe("second-attempt");
      // The gateway took it and the turn ended, with no transcript row for it.
      await act(async () => {
        gateway.emit("sessions.changed", { sessionKey, phase: "end", runId: "run-2" });
      });
      expect(result.current.isRunning).toBe(false);

      await act(async () => vi.advanceTimersByTimeAsync(8_100));
      expect(gateway.request).toHaveBeenCalledWith("agent.wait", { runId: "second-attempt", timeoutMs: 0 });
      expect(agentSends()).toHaveLength(1);
      expect(result.current.queuePauseReason).toBe("needs-person");
      expect(result.current.queuedMessages[0]).toMatchObject({
        id: "resent-once",
        deliveryIssue: expect.stringMatching(/never confirmed.*Resume/i),
      });
      expect(result.current.queuedMessages[0]?.status).toBeUndefined();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it("parks old-boot deliveries after a restart and lets the user remove or resume them", async () => {
    const gateway = new MockGatewayClient();
    gateway.snapshot = { bootedAtMs: 1_000 };
    const sessionKey = "agent:test:aa:restart-delivery-recovery";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "old-boot-run",
      });
    });
    await act(async () => {
      await result.current.sendMessage("first old-boot interrupt");
      await result.current.sendMessage("second old-boot interrupt");
    });
    await waitFor(() => {
      expect(result.current.queuedMessages).toHaveLength(2);
      expect(result.current.queuedMessages.every((message) => message.status === "delivering"))
        .toBe(true);
    });
    const oldBootIds = result.current.queuedMessages.map((message) => message.id);

    gateway.historyPayload = { messages: [], status: null, activeRunId: null };
    gateway.snapshot = { bootedAtMs: 2_000 };
    act(() => gateway.emitStatus("connected"));

    await waitFor(() => {
      expect(result.current.isQueuePaused).toBe(true);
      expect(result.current.queuedMessages).toHaveLength(2);
      expect(result.current.queuedMessages.every((message) => message.status === undefined))
        .toBe(true);
      expect(result.current.queuedMessages.every((message) =>
        message.kind === "message" &&
        message.deliveryIssue ===
          "The chat service restarted before it confirmed delivery. The message is still in Delivery. Resume to try again, or remove it."
      )).toBe(true);
    });
    expect(JSON.parse(
      window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`) ?? "{}",
    )).toMatchObject({ paused: true });

    act(() => result.current.removeQueuedMessage(oldBootIds[0]!));
    expect(result.current.queuedMessages.map((message) => message.id)).toEqual([oldBootIds[1]]);
    expect(gateway.request).not.toHaveBeenCalledWith("chat.abort", expect.anything());

    act(() => result.current.resumeQueue());
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({
          message: "second old-boot interrupt",
          idempotencyKey: oldBootIds[1],
        }),
      );
    });
  });

  it("retires an old-boot delivery that became durable before restart reconciliation", async () => {
    const gateway = new MockGatewayClient();
    gateway.snapshot = { bootedAtMs: 3_000 };
    const sessionKey = "agent:test:aa:restart-durable-delivery";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "durable-old-boot-run",
      });
    });
    await act(async () => {
      await result.current.sendMessage("persisted before restart");
    });
    await waitFor(() => expect(result.current.queuedMessages[0]?.status).toBe("delivering"));
    const clientMessageId = result.current.queuedMessages[0]!.id;

    gateway.historyPayload = {
      messages: [{
        role: "user",
        content: "persisted before restart",
        timestamp: Date.now(),
        __playerOne: {
          id: "durable-restart-row",
          seq: 1,
          clientMessageId,
        },
      }],
      status: null,
      activeRunId: null,
    };
    gateway.snapshot = { bootedAtMs: 4_000 };
    act(() => gateway.emitStatus("connected"));

    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(result.current.isQueuePaused).toBe(false);
    expect(JSON.stringify(result.current.messages)).toContain("persisted before restart");
    expect(gateway.request).not.toHaveBeenCalledWith("agent", expect.anything());
  });

  it("keeps paperclip audio and images as plain files, with no bytes in the agent frame", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:generic-audio-reference";
    const audioRef = {
      workspaceId: "workspace-test",
      path: "attachments/interview.m4a",
      fileName: "interview.m4a",
      mimeType: "audio/mp4",
      size: 140_000_000,
    };
    const imageRef = {
      workspaceId: "workspace-test",
      path: "attachments/cover.png",
      fileName: "cover.png",
      mimeType: "image/png",
      size: 256,
    };
    const message = appendAttachmentManifest("Analyse both files", [audioRef, imageRef]);
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage(
        message,
        "Keep the answer concise.",
        [
          { ...audioRef, url: "https://example.test/signed/interview.m4a" },
          imageRef,
        ],
        "Analyse both files",
        { sessionOverrides: { model: "test/model" } },
      );
    });

    // Both are ordinary files. They ride the fast inline route, the agent frame
    // carries no attachment bytes, and neither is handed to runtime
    // preprocessing -- so the audio is not transcribed uninvited and the image
    // never enters the request. The manifest in the message text is how the
    // agent finds both, and it opens them only if it decides to.
    const agentCall = gateway.request.mock.calls.find(([method]) => method === "agent");
    expect(agentCall).toBeDefined();
    expect((agentCall![1] as { attachments?: unknown }).attachments).toBeUndefined();
    expect((agentCall![1] as { message?: string }).message).toBe(message);
    expect(gateway.request).not.toHaveBeenCalledWith("chat.appendMessage", expect.anything());
  });

  it("sends image attachments as workspace references, never as inline bytes", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:image-reference-transport";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("Describe this image", undefined, [{
        mimeType: "image/png",
        fileName: "diagram.png",
        workspaceId: "workspace-test",
        path: "attachments/diagram.png",
        size: 2048,
      }]);
    });

    // An image is an ordinary file. It stays on the fast inline route and the
    // request carries NO attachment bytes at all -- the agent learns about it
    // from the manifest path and opens it only if it decides to look. Putting
    // the photo in the request would bloat this turn and every cached turn
    // after it.
    const agentCall = gateway.request.mock.calls.find(([method]) => method === "agent");
    expect(agentCall).toBeDefined();
    expect((agentCall![1] as { attachments?: unknown }).attachments).toBeUndefined();
    expect(gateway.request).not.toHaveBeenCalledWith("chat.appendMessage", expect.anything());
    const stored = window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`) ?? "";
    expect(stored).not.toContain("content");
  });

  it("forwards a voice-note reference to the agent so it can be decoded", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:voice-reference-forwarded";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("", undefined, [{
        mimeType: "audio/webm",
        fileName: "recording.webm",
        workspaceId: "workspace-test",
        path: "attachments/recording.webm",
        size: 29_000,
        origin: "voice-recorder",
      }], "Voice note");
    });

    // The reference must reach the runtime or the recording arrives as a file
    // with no transcript. It carries no bytes -- decoding happens runtime-side
    // from the workspace path.
    const agentCall = gateway.request.mock.calls.find(([method]) => method === "agent");
    expect(agentCall).toBeDefined();
    const sent = (agentCall![1] as {
      attachments?: Array<{ path?: string; content?: unknown; origin?: string }>;
    }).attachments;
    expect(sent?.[0]?.path).toBe("attachments/recording.webm");
    expect(sent?.[0]?.content).toBeUndefined();
  });

  it("keeps paperclip audio on the fast inline route without transcribing it", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:paperclip-audio-inline";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("Keep this for later", undefined, [{
        mimeType: "audio/mp4",
        fileName: "interview.m4a",
        workspaceId: "workspace-test",
        path: "attachments/interview.m4a",
        size: 4096,
      }]);
    });

    // An attached audio file is an ordinary file: the agent decides whether to
    // transcribe it, so it must not be routed into runtime preprocessing.
    expect(gateway.request).toHaveBeenCalledWith("agent", expect.anything());
    expect(gateway.request).not.toHaveBeenCalledWith("chat.appendMessage", expect.anything());
  });

  it("cancels a long voice-note delivery through the durable delivery method", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:cancel-long-voice-note";
    const clientId = "long-voice-note-browser-row";
    const audioRef = {
      workspaceId: "workspace-test",
      path: "attachments/long-recording.m4a",
      fileName: "long-recording.m4a",
      mimeType: "audio/mp4",
      size: 140_000_000,
      origin: "voice-recorder" as const,
    };
    window.localStorage.setItem(
      `player-one:chat-queue:${sessionKey}`,
      JSON.stringify({
        version: 1,
        paused: true,
        pending: [{
          kind: "message",
          id: clientId,
          createdAt: Date.now(),
          sessionKey,
          text: appendAttachmentManifest("", [audioRef]),
          displayText: "Long recording",
          attachments: [audioRef],
        }],
      }),
    );
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.queuedCount).toBe(1));

    await act(async () => {
      await result.current.sendNowFromQueue(clientId);
    });
    await waitFor(() => expect(result.current.queuedMessages[0]?.status).toBe("delivering"));

    act(() => result.current.removeQueuedMessage(clientId));

    expect(gateway.request).toHaveBeenCalledWith("chat.deliveryCancel", {
      sessionKey,
      idempotencyKey: clientId,
    });
    await waitFor(() => expect(result.current.queuedCount).toBe(0));
  });

  it("shows durable voice-note processing as running and cancels it from Stop", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:stop-audio-processing";
    const clientId = "stop-audio-processing-row";
    const audioRef = {
      workspaceId: "workspace-test",
      path: "attachments/interview.m4a",
      fileName: "interview.m4a",
      mimeType: "audio/mp4",
      size: 140_000_000,
      origin: "voice-recorder" as const,
    };
    window.localStorage.setItem(
      `player-one:chat-queue:${sessionKey}`,
      JSON.stringify({
        version: 1,
        paused: true,
        pending: [{
          kind: "message",
          id: clientId,
          createdAt: Date.now(),
          sessionKey,
          text: appendAttachmentManifest("Summarise this", [audioRef]),
          displayText: "Summarise this",
          attachments: [audioRef],
        }],
      }),
    );
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.queuedCount).toBe(1));

    await act(async () => {
      await result.current.sendNowFromQueue(clientId);
    });
    await waitFor(() => {
      expect(result.current.isRunning).toBe(true);
      expect(result.current.queuedMessages[0]).toMatchObject({
        status: "delivering",
        processingKind: "audio",
        cancellable: true,
      });
    });

    await act(async () => {
      await result.current.cancelRun();
    });

    expect(gateway.request).toHaveBeenCalledWith("chat.deliveryCancel", {
      sessionKey,
      idempotencyKey: clientId,
    });
    expect(result.current.queuedCount).toBe(0);
    expect(result.current.isRunning).toBe(false);
    expect(result.current.isQueuePaused).toBe(false);
  });

  it("keeps a server-receipted voice delivery owned across a runtime restart", async () => {
    const gateway = new MockGatewayClient();
    gateway.snapshot = { bootedAtMs: 10_000 };
    const sessionKey = "agent:test:aa:durable-voice-restart";
    const clientId = "voice-browser-row";
    const voiceRef = {
      workspaceId: "workspace-test",
      path: "attachments/voice.webm",
      fileName: "voice.webm",
      mimeType: "audio/webm",
      size: LONG_VOICE_NOTE_BYTES,
      origin: "voice-recorder" as const,
    };
    window.localStorage.setItem(
      `player-one:chat-queue:${sessionKey}`,
      JSON.stringify({
        version: 1,
        paused: true,
        pending: [{
          kind: "message",
          id: clientId,
          createdAt: Date.now(),
          sessionKey,
          text: appendAttachmentManifest("", [voiceRef]),
          displayText: "Voice note",
          attachments: [voiceRef],
        }],
      }),
    );
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => expect(result.current.queuedCount).toBe(1));
    await act(async () => {
      await result.current.sendNowFromQueue(clientId);
    });

    expect(gateway.request).toHaveBeenCalledWith(
      "chat.appendMessage",
      expect.objectContaining({
        sessionKey,
        idempotencyKey: clientId,
        startTurn: true,
        displayText: "Voice note",
      }),
    );
    await waitFor(() => expect(result.current.queuedMessages[0]?.status).toBe("delivering"));
    expect(JSON.parse(
      window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`) ?? "{}",
    )).toMatchObject({
      pending: [{ id: clientId, serverDeliveryId: `delivery:${clientId}` }],
    });
    act(() => result.current.resumeQueue());
    expect(result.current.isQueuePaused).toBe(false);

    gateway.snapshot = { bootedAtMs: 11_000 };
    act(() => gateway.emitStatus("connected"));

    await waitFor(() => expect(result.current.queuedMessages[0]?.status).toBe("delivering"));
    expect(result.current.isQueuePaused).toBe(false);
    expect(result.current.queuedMessages[0]).toMatchObject({
      id: clientId,
      deliveryIssue: undefined,
    });

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "voice-durable-row",
        messageSeq: 1,
        message: {
          role: "user",
          content: "transcribed voice note",
          timestamp: Date.now(),
          __playerOne: {
            id: "voice-durable-row",
            seq: 1,
            clientMessageId: clientId,
          },
        },
      });
    });
    await waitFor(() => expect(result.current.queuedCount).toBe(0));
  });

  it("parks a dropped voice delivery after restore without relying on a failure transcript", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:dropped-voice-restore";
    const clientId = "dropped-voice-browser-row";
    gateway.deliveryStatusPayloads.set(clientId, {
      status: "dropped",
      deliveryId: `delivery:${clientId}`,
      lastError: "failure notice append also failed",
    });
    window.localStorage.setItem(
      `player-one:chat-queue:${sessionKey}`,
      JSON.stringify({
        version: 1,
        paused: false,
        pending: [{
          kind: "message",
          id: clientId,
          createdAt: Date.now(),
          sessionKey,
          text: "Voice note",
          displayText: "Voice note",
          attachments: [{
            workspaceId: "workspace-test",
            path: "attachments/dropped.webm",
            fileName: "dropped.webm",
            mimeType: "audio/webm",
            size: LONG_VOICE_NOTE_BYTES,
            origin: "voice-recorder",
          }],
          serverDeliveryId: `delivery:${clientId}`,
        }],
      }),
    );

    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => {
      expect(result.current.isQueuePaused).toBe(true);
      expect(result.current.queuedMessages[0]).toMatchObject({
        id: clientId,
        status: undefined,
        deliveryIssue: expect.stringContaining("still saved"),
      });
    });
    const stored = JSON.parse(
      window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`) ?? "{}",
    ) as { pending?: Array<{ serverAttemptId?: string; serverDeliveryId?: string }> };
    expect(stored.pending?.[0]?.serverAttemptId).toEqual(expect.any(String));
    expect(stored.pending?.[0]?.serverAttemptId).not.toBe(clientId);
    expect(stored.pending?.[0]?.serverDeliveryId).toBeUndefined();
  });

  it("rotates a dropped attempt when the browser lost its original delivery receipt", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:dropped-voice-lost-receipt";
    const clientId = "dropped-lost-receipt-row";
    const voiceRef = {
      workspaceId: "workspace-test",
      path: "attachments/dropped-lost-receipt.webm",
      fileName: "dropped-lost-receipt.webm",
      mimeType: "audio/webm",
      size: LONG_VOICE_NOTE_BYTES,
      origin: "voice-recorder" as const,
    };
    gateway.appendMessagePayloads.set(clientId, {
      deliveryId: `delivery:${clientId}`,
      deliveryStatus: "dropped",
    });
    window.localStorage.setItem(
      `player-one:chat-queue:${sessionKey}`,
      JSON.stringify({
        version: 1,
        paused: true,
        pending: [{
          kind: "message",
          id: clientId,
          createdAt: Date.now(),
          sessionKey,
          text: appendAttachmentManifest("", [voiceRef]),
          displayText: "Voice note",
          attachments: [voiceRef],
        }],
      }),
    );
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.queuedCount).toBe(1));

    await act(async () => {
      await result.current.sendNowFromQueue(clientId);
    });
    await waitFor(() => {
      expect(result.current.isQueuePaused).toBe(true);
      expect(result.current.queuedMessages[0]).toMatchObject({
        id: clientId,
        status: undefined,
        deliveryIssue: expect.stringContaining("still saved"),
      });
    });
    const stored = JSON.parse(
      window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`) ?? "{}",
    ) as { pending?: Array<{ serverAttemptId?: string }> };
    const retryId = stored.pending?.[0]?.serverAttemptId;
    expect(retryId).toEqual(expect.any(String));
    expect(retryId).not.toBe(clientId);

    act(() => result.current.resumeQueue());
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.appendMessage",
        expect.objectContaining({ idempotencyKey: retryId }),
      );
    });
  });

  it("parks a missing delivery for a same-identity retry after checking the transcript", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:missing-voice-restore";
    const clientId = "missing-voice-browser-row";
    gateway.deliveryStatusPayloads.set(clientId, { status: "missing" });
    window.localStorage.setItem(
      `player-one:chat-queue:${sessionKey}`,
      JSON.stringify({
        version: 1,
        paused: false,
        pending: [{
          kind: "message",
          id: clientId,
          createdAt: Date.now(),
          sessionKey,
          text: "Voice note",
          displayText: "Voice note",
          attachments: [{
            workspaceId: "workspace-test",
            path: "attachments/missing.webm",
            fileName: "missing.webm",
            mimeType: "audio/webm",
            size: LONG_VOICE_NOTE_BYTES,
            origin: "voice-recorder",
          }],
          serverDeliveryId: `delivery:${clientId}`,
        }],
      }),
    );

    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => {
      expect(result.current.isQueuePaused).toBe(true);
      expect(result.current.queuedMessages[0]).toMatchObject({
        kind: "message",
        deliveryIssue: expect.stringContaining("couldn’t confirm this delivery"),
      });
    });
    const stored = JSON.parse(
      window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`) ?? "{}",
    ) as { pending?: Array<{ serverAttemptId?: string; serverDeliveryId?: string }> };
    expect(stored.pending?.[0]?.serverAttemptId).toBeUndefined();
    expect(stored.pending?.[0]?.serverDeliveryId).toBeUndefined();

    act(() => result.current.resumeQueue());
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.appendMessage",
        expect.objectContaining({ idempotencyKey: clientId }),
      );
    });
  });

  it("retires a missing receipt when the matching durable transcript row exists", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:missing-receipt-with-transcript";
    const clientId = "missing-receipt-transcript-row";
    gateway.deliveryStatusPayloads.set(clientId, { status: "missing" });
    gateway.historyPayload = {
      messages: [{
        role: "user",
        content: "transcribed voice note",
        timestamp: Date.now(),
        __playerOne: {
          id: "durable-voice-row",
          seq: 1,
          clientMessageId: clientId,
        },
      }],
      status: null,
      activeRunId: null,
    };
    window.localStorage.setItem(
      `player-one:chat-queue:${sessionKey}`,
      JSON.stringify({
        version: 1,
        paused: false,
        pending: [{
          kind: "message",
          id: clientId,
          createdAt: Date.now(),
          sessionKey,
          text: "Voice note",
          displayText: "Voice note",
          attachments: [{
            workspaceId: "workspace-test",
            path: "attachments/found.webm",
            fileName: "found.webm",
            mimeType: "audio/webm",
            size: LONG_VOICE_NOTE_BYTES,
            origin: "voice-recorder",
          }],
          serverDeliveryId: `delivery:${clientId}`,
        }],
      }),
    );

    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(gateway.request).not.toHaveBeenCalledWith(
      "chat.appendMessage",
      expect.anything(),
    );
  });

  it("keeps a terminally failed voice delivery removable and gives retry a fresh identity", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:failed-voice-delivery";
    const clientId = "failed-voice-row";
    const voiceRef = {
      workspaceId: "workspace-test",
      path: "attachments/failed.webm",
      fileName: "failed.webm",
      mimeType: "audio/webm",
      size: LONG_VOICE_NOTE_BYTES,
      origin: "voice-recorder" as const,
    };
    window.localStorage.setItem(
      `player-one:chat-queue:${sessionKey}`,
      JSON.stringify({
        version: 1,
        paused: true,
        pending: [{
          kind: "message",
          id: clientId,
          createdAt: Date.now(),
          sessionKey,
          text: appendAttachmentManifest("", [voiceRef]),
          displayText: "Voice note",
          attachments: [voiceRef],
        }],
      }),
    );
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.queuedCount).toBe(1));
    await act(async () => {
      await result.current.sendNowFromQueue(clientId);
    });
    const firstDeliveryId = `delivery:${clientId}`;

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "voice-delivery-failed",
        messageSeq: 1,
        message: {
          role: "user",
          content: "[system] Voice delivery failed",
          timestamp: Date.now(),
          playerOneSystem: {
            type: "session-input-failed",
            severity: "warn",
            data: { deliveryId: firstDeliveryId },
          },
          __playerOne: { id: "voice-delivery-failed", seq: 1 },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.isQueuePaused).toBe(true);
      expect(result.current.queuedMessages[0]).toMatchObject({
        id: clientId,
        status: undefined,
        deliveryIssue: expect.stringContaining("still saved"),
      });
    });
    const stored = JSON.parse(
      window.localStorage.getItem(`player-one:chat-queue:${sessionKey}`) ?? "{}",
    ) as { pending?: Array<{ serverAttemptId?: string; serverDeliveryId?: string }> };
    const retryId = stored.pending?.[0]?.serverAttemptId;
    expect(retryId).toEqual(expect.any(String));
    expect(retryId).not.toBe(clientId);
    expect(stored.pending?.[0]?.serverDeliveryId).toBeUndefined();

    act(() => result.current.resumeQueue());
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.appendMessage",
        expect.objectContaining({ idempotencyKey: retryId }),
      );
    });
  });

  it("does not release a delivery on an ordinary same-boot reconnect", async () => {
    const gateway = new MockGatewayClient();
    gateway.snapshot = { bootedAtMs: 5_000 };
    const sessionKey = "agent:test:aa:same-boot-delivery";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "same-boot-run",
      });
    });
    await act(async () => {
      await result.current.sendMessage("keep this delivery owned");
    });
    await waitFor(() => expect(result.current.queuedMessages[0]?.status).toBe("delivering"));
    const activityCallsBeforeReconnect = gateway.request.mock.calls
      .filter(([method]) => method === "chat.activity").length;

    gateway.historyPayload = { messages: [], status: null, activeRunId: null };
    act(() => gateway.emitStatus("connected"));
    await waitFor(() => {
      expect(gateway.request.mock.calls.filter(([method]) => method === "chat.activity").length)
        .toBeGreaterThan(activityCallsBeforeReconnect);
    });

    expect(result.current.isQueuePaused).toBe(false);
    expect(result.current.queuedMessages[0]).toMatchObject({
      status: "delivering",
      deliveryIssue: undefined,
    });
  });

  it("does not park a message created on the new boot while restart reconciliation is running", async () => {
    const gateway = new MockGatewayClient();
    gateway.snapshot = { bootedAtMs: 6_000 };
    const sessionKey = "agent:test:aa:restart-new-boot-send";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "old-boot-concurrent-run",
      });
    });
    await act(async () => {
      await result.current.sendMessage("old-boot delivery");
    });
    await waitFor(() => expect(result.current.queuedMessages[0]?.status).toBe("delivering"));
    const oldBootId = result.current.queuedMessages[0]!.id;

    const reconnectHistory = deferred();
    gateway.historyPageGate = reconnectHistory.promise;
    gateway.historyPayload = { messages: [], status: null, activeRunId: null };
    gateway.snapshot = { bootedAtMs: 7_000 };
    act(() => gateway.emitStatus("connected"));
    await waitFor(() => expect(gateway.historyPageRequestsInFlight).toBeGreaterThan(0));

    await act(async () => {
      await result.current.sendMessage("new-boot queued message");
    });
    const newBootRow = result.current.queuedMessages.find((message) =>
      JSON.stringify(message).includes("new-boot queued message")
    );
    expect(newBootRow).toBeDefined();

    reconnectHistory.resolve();
    await waitFor(() => expect(result.current.isQueuePaused).toBe(true));

    expect(result.current.queuedMessages.find((message) => message.id === oldBootId))
      .toMatchObject({ status: undefined, deliveryIssue: expect.stringContaining("restarted") });
    expect(result.current.queuedMessages.find((message) => message.id === newBootRow!.id))
      .toMatchObject({ status: undefined, deliveryIssue: undefined });
  });

  it("reports when an interrupt was rejected and queued for the next turn", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:steer-origin-mismatch";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "active-run",
      });
    });
    await act(async () => {
      await result.current.sendMessage("please change direction");
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ message: "please change direction" }),
      );
    });
    const sendCall = gateway.request.mock.calls.find(([method]) => method === "chat.send");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();

    act(() => {
      gateway.emit("chat", {
        runId: idempotencyKey,
        sessionKey,
        state: "queued",
        reason: "origin_mismatch",
      });
    });

    expect(result.current.queuedMessages[0]).toMatchObject({
      status: "delivering",
      deliveryIssue:
        "Couldn’t add this message to the current reply. It will be sent next.",
    });

    await act(async () => {
      result.current.removeQueuedMessage(idempotencyKey!);
      await Promise.resolve();
    });
    // Withdrawn from the next-turn queue, never stopped: chat.abort with a run
    // id stops a message that has already started and pauses the rest.
    expect(gateway.request).toHaveBeenCalledWith("chat.deliveryCancel", {
      sessionKey,
      idempotencyKey,
    });
    expect(gateway.request).not.toHaveBeenCalledWith("chat.abort", expect.anything());
    await waitFor(() => expect(result.current.queuedCount).toBe(0));
  });

  it("leaves a message that stopped the running reply as an ordinary delivering row, with no text (T-0133da574a66)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:steer-interrupted";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", { sessionKey, phase: "start", runId: "active-run" });
    });
    await act(async () => {
      await result.current.sendMessage("stop and do this");
    });
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ message: "stop and do this" }),
      );
    });
    const sendCall = gateway.request.mock.calls.find(([method]) => method === "chat.send");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)?.idempotencyKey;

    act(() => {
      gateway.emit("chat", { runId: idempotencyKey, sessionKey, state: "queued", reason: "interrupted" });
    });

    expect(result.current.queuedMessages[0]).toMatchObject({
      status: "delivering",
      deliveryIssue: undefined,
    });
  });

  describe("Remove on a message delivering into the running reply (#20)", () => {
    async function twoMessagesDeliveringMidReply(sessionKey: string) {
      const gateway = new MockGatewayClient();
      const hook = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );
      await waitFor(() => expect(hook.result.current.isLoadingHistory).toBe(false));
      act(() => {
        gateway.emit("sessions.changed", { sessionKey, phase: "start", runId: "active-run" });
      });
      await act(async () => {
        await hook.result.current.sendMessage("first mid-reply message");
        await hook.result.current.sendMessage("second mid-reply message");
      });
      await waitFor(() => {
        expect(hook.result.current.queuedMessages).toHaveLength(2);
        expect(hook.result.current.queuedMessages.every((message) => message.status === "delivering"))
          .toBe(true);
      });
      const [firstId, secondId] = hook.result.current.queuedMessages.map((message) => message.id);
      return { gateway, result: hook.result, firstId: firstId!, secondId: secondId! };
    }

    it("takes one message back without stopping the reply or touching the other", async () => {
      const sessionKey = "agent:test:aa:withdraw-delivering";
      const { gateway, result, firstId, secondId } = await twoMessagesDeliveringMidReply(sessionKey);
      expect(result.current.isRunning).toBe(true);

      await act(async () => {
        result.current.removeQueuedMessage(firstId);
        await Promise.resolve();
      });

      expect(gateway.request).toHaveBeenCalledWith("chat.deliveryCancel", {
        sessionKey,
        idempotencyKey: firstId,
      });
      await waitFor(() => expect(result.current.queuedMessages.map((message) => message.id)).toEqual([secondId]));
      expect(result.current.queuedMessages[0]).toMatchObject({ status: "delivering" });
      expect(result.current.isRunning).toBe(true);
      expect(result.current.isQueuePaused).toBe(false);
      expect(gateway.request).not.toHaveBeenCalledWith("chat.abort", expect.anything());
      expect(mocks.toastSuccess).toHaveBeenCalledWith("Message removed. The agent never saw it.");
    });

    it("keeps a message the agent has already read, marks it read and says so", async () => {
      const sessionKey = "agent:test:aa:withdraw-read";
      const { gateway, result, firstId, secondId } = await twoMessagesDeliveringMidReply(sessionKey);
      gateway.deliveryCancelPayloads.set(firstId, { cancelled: false, reason: "read" });

      await act(async () => {
        result.current.removeQueuedMessage(firstId);
        await Promise.resolve();
      });

      await waitFor(() => expect(result.current.queuedMessages.find((message) => message.id === firstId))
        .toMatchObject({ status: "delivering", agentRead: true }));
      expect(result.current.queuedMessages.find((message) => message.id === secondId))
        .not.toHaveProperty("agentRead");
      expect(mocks.toastError).toHaveBeenCalledWith(
        "The agent has already read this message, so it can’t be removed.",
      );
      expect(mocks.toastSuccess).not.toHaveBeenCalled();
      expect(result.current.isRunning).toBe(true);

      // Past the point of recall, a second press asks nothing.
      const cancels = () => gateway.request.mock.calls.filter(([method]) => method === "chat.deliveryCancel").length;
      const before = cancels();
      act(() => result.current.removeQueuedMessage(firstId));
      expect(cancels()).toBe(before);
    });

    it("says the reply is stopping when the runtime is taking the turn down", async () => {
      const sessionKey = "agent:test:aa:withdraw-stopping";
      const { gateway, result, firstId } = await twoMessagesDeliveringMidReply(sessionKey);
      gateway.deliveryCancelPayloads.set(firstId, { cancelled: false, reason: "stopping" });

      await act(async () => {
        result.current.removeQueuedMessage(firstId);
        await Promise.resolve();
      });

      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(
        "The reply is stopping. If the agent hadn’t read this message yet, it comes back to your queue.",
      ));
      expect(result.current.queuedMessages.map((message) => message.id)).toContain(firstId);
      expect(result.current.queuedMessages.find((message) => message.id === firstId))
        .not.toHaveProperty("agentRead");
    });
  });

  it("keeps replacement-run output when a steer misses the final seam", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:steer-final-seam-fallback";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "original-run",
        stream: "lifecycle",
        data: { phase: "start" },
      });
    });
    await act(async () => {
      await result.current.sendMessage("follow up at the seam");
    });
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ message: "follow up at the seam" }),
      );
    });
    const sendCall = gateway.request.mock.calls.find(([method]) => method === "chat.send");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();

    // The routing signal is deliberately absent. The accepted steer missed the
    // final seam and the runtime started its follow-up under the stable client
    // run ID before cursor repair supplied the durable user row.
    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: idempotencyKey,
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: idempotencyKey,
        stream: "assistant",
        data: {
          text: "replacement reply survives",
          delta: "replacement reply survives",
        },
      });
    });
    await waitFor(() => {
      expect(JSON.stringify(result.current.messages)).toContain("replacement reply survives");
    });

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "follow-up-user",
        messageSeq: 1,
        message: {
          role: "user",
          content: "follow up at the seam",
          __playerOne: {
            id: "follow-up-user",
            seq: 1,
            clientMessageId: idempotencyKey,
          },
        },
      });
    });

    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(JSON.stringify(result.current.messages)).toContain("replacement reply survives");
  });

  // T-cbf778d4a8f4 (review-748 P1-3): an open chat's turn that ended on another account (a plan sign-in to the same
  // provider's key) says so on the chip when the turn ends: the end's activity read carries `accountBilling`.
  it("takes the chat's account billing from the activity read at a turn's end", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:account-billing-at-end";
    gateway.historyPayload = {
      ...gateway.historyPayload,
      messages: [{ role: "user", content: "first question", __playerOne: { id: "u-1", seq: 1 } }],
      accountBilling: [{ provider: "xai", billing: "in_your_plan" }],
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    await waitFor(() =>
      expect(result.current.sessionAccountBilling).toEqual([{ provider: "xai", billing: "in_your_plan" }]),
    );

    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "start" } });
    });
    gateway.historyPayload = {
      ...gateway.historyPayload,
      accountBilling: [{ provider: "xai", billing: "pay_per_use" }],
    };
    const activityCallsBefore = gateway.request.mock.calls.filter(([m]) => m === "chat.activity").length;
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "end" } });
    });
    await waitFor(() => {
      expect(gateway.request.mock.calls.filter(([m]) => m === "chat.activity").length)
        .toBeGreaterThan(activityCallsBefore);
    }, { timeout: 4_000 });
    await waitFor(() =>
      expect(result.current.sessionAccountBilling).toEqual([{ provider: "xai", billing: "pay_per_use" }]),
    );
  });

  // T-614c41700827: a finished reply drew twice, the second copy stuck on
  // "Mulling it over". The run's end probes chat.activity 1.25 s later; the
  // runtime can still report the ended run as running then (its abort
  // controller is not yet cleaned up). Applying that stale snapshot revived
  // the run and bumped the stream generation, so the end's own transcript sync
  // skipped its overlay clear. The ended reply's overlay then outlived the
  // run, and the next message's user row split it off as a second, running
  // copy. D-9066fcf92eac: when the run ends, the server's history replaces the
  // streamed message.
  it("shows a finished reply once after a stale post-end activity read and the next message (T-614c41700827)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:finished-reply-once";
    const answer = "The finished answer, shown once.";
    gateway.historyPayload = {
      ...gateway.historyPayload,
      messages: [
        { role: "user", content: "first question", __playerOne: { id: "u-1", seq: 1 } },
      ],
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "start" } });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-1",
        stream: "assistant",
        data: { text: answer, delta: answer },
      });
    });
    await waitFor(() => expect(JSON.stringify(result.current.messages)).toContain(answer));

    // The reply is durable, but the activity still names the ended run, and
    // the end's transcript sync is slower than its activity probe.
    const historyReady = deferred();
    gateway.historyPageGate = historyReady.promise;
    gateway.historyPayload = {
      ...gateway.historyPayload,
      status: "running",
      activeRunId: "run-1",
      messages: [
        { role: "user", content: "first question", __playerOne: { id: "u-1", seq: 1 } },
        { role: "assistant", content: [{ type: "text", text: answer }], __playerOne: { id: "a-1", seq: 2 } },
      ],
    };
    const activityCallsBefore = gateway.request.mock.calls.filter(([m]) => m === "chat.activity").length;
    act(() => {
      // The durable row is pushed as it is written, ahead of the run's end.
      gateway.emit("session.message", {
        sessionKey,
        messageId: "a-1",
        messageSeq: 2,
        message: { role: "assistant", content: [{ type: "text", text: answer }], __playerOne: { id: "a-1", seq: 2 } },
      });
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "end" } });
    });
    await waitFor(() => {
      expect(gateway.request.mock.calls.filter(([m]) => m === "chat.activity").length)
        .toBeGreaterThan(activityCallsBefore);
    }, { timeout: 4_000 });
    // Let the stale snapshot apply before the sync lands.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    gateway.historyPayload = { ...gateway.historyPayload, status: null, activeRunId: null };
    await act(async () => {
      historyReady.resolve();
      await historyReady.promise;
    });
    gateway.historyPageGate = null;
    await waitFor(() => expect(gateway.historyPageRequestsInFlight).toBe(0));
    await waitFor(() => {
      expect(result.current.messages.filter((m) => m.role === "assistant")).toHaveLength(1);
    });

    // The operator's next message, sent after the reply had finished.
    await act(async () => {
      await result.current.sendMessage("second question");
    });
    // Its durable row, as the runtime pushes it once the send is taken.
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "u-2",
        messageSeq: 3,
        message: { role: "user", content: "second question", __playerOne: { id: "u-2", seq: 3 } },
      });
    });
    await waitFor(() => expect(JSON.stringify(result.current.messages)).toContain("second question"));

    const copies = result.current.messages.filter(
      (m) => m.role === "assistant" && JSON.stringify(m.content).includes(answer),
    );
    expect(copies).toHaveLength(1);
    // The one copy is the durable row, not the live overlay.
    expect(copies[0].messageId).toBe("a-1");
    expect(copies[0].liveTail).toBeUndefined();
    const lastUser = result.current.messages.map((m) => m.role).lastIndexOf("user");
    const afterNext = result.current.messages.slice(lastUser + 1);
    // No overlay of the ended reply drawn after the new message.
    expect(afterNext.filter((m) => JSON.stringify(m.content).includes(answer))).toHaveLength(0);
  });

  // Controls for the pin above: the post-end guard holds only the ended run.
  // A reading with no run id is held, then read again when the window closes:
  // the run's start frame is missed here, so only that read can adopt it.
  it("adopts an unnamed active run once the post-end window closes (T-614c41700827)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:post-end-recheck";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "start" } });
    });
    await waitFor(() => expect(result.current.isRunning).toBe(true));
    gateway.historyPayload = { ...gateway.historyPayload, status: "running", activeRunId: null };
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "end" } });
    });
    await waitFor(() => expect(result.current.isRunning).toBe(false));
    // Inside the window the unnamed reading may be the ended run...
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    });
    expect(result.current.isRunning).toBe(false);
    // ...and once it closes, the run still reported active is adopted.
    await waitFor(() => expect(result.current.isRunning).toBe(true), { timeout: 6_000 });
  }, 12_000);

  // Hawk's review of #171: a reading that names another run is a new run,
  // adopted at the first probe, and it starts from a fresh overlay, not the
  // ended reply's, which is still waiting for its end-of-run clear.
  it.each([false, true])("adopts another named run at once after an end, without the ended reply's overlay, compacting=%s (T-614c41700827)", async (compacting) => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:post-end-other-run";
    const answerA = "Run one's finished answer.";
    const answerB = "Run two is under way.";
    gateway.historyPayload = {
      ...gateway.historyPayload,
      messages: [{ role: "user", content: "first question", __playerOne: { id: "u-1", seq: 1 } }],
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "start" } });
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "assistant", data: { text: answerA, delta: answerA } });
    });
    await waitFor(() => expect(JSON.stringify(result.current.messages)).toContain(answerA));

    // Run one's end sync is held; another tab's run two has started and this
    // tab missed its start frame.
    const historyReady = deferred();
    gateway.historyPageGate = historyReady.promise;
    gateway.historyPayload = {
      ...gateway.historyPayload,
      status: "running",
      activeRunId: "run-2",
      // Hawk: run two can already be compacting at the first read.
      ...(compacting
        ? { sessionActivity: { state: "running", active: true, activeRunId: "run-2", compacting: true } }
        : {}),
      messages: [
        { role: "user", content: "first question", __playerOne: { id: "u-1", seq: 1 } },
        { role: "assistant", content: [{ type: "text", text: answerA }], __playerOne: { id: "a-1", seq: 2 } },
        { role: "user", content: "from another tab", __playerOne: { id: "u-2", seq: 3 } },
      ],
    };
    const endedAt = Date.now();
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "a-1",
        messageSeq: 2,
        message: { role: "assistant", content: [{ type: "text", text: answerA }], __playerOne: { id: "a-1", seq: 2 } },
      });
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "end" } });
    });
    await waitFor(() => expect(result.current.isRunning).toBe(false));
    await waitFor(() => expect(result.current.isRunning).toBe(true), { timeout: 3_000 });
    expect(Date.now() - endedAt).toBeLessThan(5_000);

    // Run two's user row lands before its first live frame: an overlay carried
    // over from run one would draw run one's reply again below it, here.
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "u-2",
        messageSeq: 3,
        message: { role: "user", content: "from another tab", __playerOne: { id: "u-2", seq: 3 } },
      });
    });
    await waitFor(() => expect(JSON.stringify(result.current.messages)).toContain("from another tab"));
    const copiesOfA = () => result.current.messages.filter(
      (m) => m.role === "assistant" && JSON.stringify(m.content).includes(answerA),
    );
    expect(copiesOfA()).toHaveLength(1);
    expect(copiesOfA()[0].messageId).toBe("a-1");

    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-2", stream: "assistant", data: { text: answerB, delta: answerB } });
    });
    await waitFor(() => expect(JSON.stringify(result.current.messages)).toContain(answerB));
    expect(Date.now() - endedAt).toBeLessThan(5_000);
    expect(copiesOfA()).toHaveLength(1);

    await act(async () => {
      historyReady.resolve();
      await historyReady.promise;
    });
    gateway.historyPageGate = null;
  }, 12_000);

  // Hawk's review of #171: a reconnect inside the window still repairs the
  // transcript it asked for, though the stale reading itself is ignored.
  it("repairs a missed row on reconnect inside the post-end window (T-614c41700827)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:post-end-reconnect";
    const answer = "The finished answer.";
    gateway.historyPayload = {
      ...gateway.historyPayload,
      messages: [{ role: "user", content: "first question", __playerOne: { id: "u-1", seq: 1 } }],
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const durable = [
      { role: "user", content: "first question", __playerOne: { id: "u-1", seq: 1 } },
      { role: "assistant", content: [{ type: "text", text: answer }], __playerOne: { id: "a-1", seq: 2 } },
    ];
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "start" } });
      gateway.emit("session.message", { sessionKey, messageId: "a-1", messageSeq: 2, message: durable[1] });
    });
    gateway.historyPayload = { ...gateway.historyPayload, status: "running", activeRunId: "run-1", messages: durable };
    const endedAt = Date.now();
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "end" } });
    });
    await waitFor(() => expect(result.current.isRunning).toBe(false));
    await waitFor(() => expect(gateway.historyPageRequestsInFlight).toBe(0));

    // A row this tab never saw pushed, then a reconnect while the activity
    // still names the ended run.
    gateway.historyPayload = {
      ...gateway.historyPayload,
      messages: [
        ...durable,
        { role: "assistant", content: [{ type: "text", text: "A row only the cursor has." }], __playerOne: { id: "a-2", seq: 3 } },
      ],
    };
    act(() => gateway.emitStatus("connected"));
    await waitFor(
      () => expect(JSON.stringify(result.current.messages)).toContain("A row only the cursor has."),
      { timeout: 3_000 },
    );
    expect(Date.now() - endedAt).toBeLessThan(5_000);
    expect(result.current.isRunning).toBe(false);
  }, 12_000);

  it("adopts an in-flight compaction from session activity on a fresh load", async () => {
    // A page opened MID-compaction never saw the start frame, so the server's
    // in-flight flag is its only source. Without this a freshly loaded tab
    // showed a frozen-looking chat until the compaction ended.
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:compaction-adopt";
    gateway.historyPayload = {
      messages: [],
      status: null,
      activeRunId: null,
      sessionActivity: {
        sessionKey,
        state: "idle",
        active: false,
        compacting: true,
        awaitingUser: false,
        source: "idle",
        updatedAt: Date.now(),
      },
    };
    const { result } = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), {
      wrapper: createWrapper(gateway),
    });

    await waitFor(() => expect(result.current.isCompacting).toBe(true));
  });

  it("does not clear a live compaction when a stale activity snapshot says otherwise", async () => {
    // Adoption is SET-ONLY. An activity snapshot can predate a start frame the
    // client already processed; clearing on that stale false would blank the
    // indicator for the rest of the compaction.
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:compaction-stale";
    const { result } = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), {
      wrapper: createWrapper(gateway),
    });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-compaction",
        stream: "compaction",
        data: { phase: "start" },
      });
    });
    await waitFor(() => expect(result.current.isCompacting).toBe(true));

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "update",
        sessionActivity: {
          sessionKey,
          state: "running",
          active: true,
          compacting: false,
          awaitingUser: false,
          source: "active_run",
          updatedAt: Date.now() - 60_000,
        },
      });
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(result.current.isCompacting).toBe(true);
  });

  it("reports a compaction as live activity even with no tracked run", async () => {
    // Compaction can start without this client tracking a run (a manual
    // /compact, or another tab's run). The untracked-run guard drops every
    // other stream in that case, which is why compaction "often seems to miss"
    // showing as activity.
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:compaction-activity";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    expect(result.current.isCompacting).toBe(false);

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "untracked-compaction-run",
        stream: "compaction",
        data: { phase: "start" },
      });
    });

    await waitFor(() => expect(result.current.isCompacting).toBe(true));
    // The compaction is the activity: it makes no running reply of its own. Its card says what is happening, and the
    // chat shows no working state for it (hooks/useLiveCompaction.ts).
    expect(result.current.isRunning).toBe(false);

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "untracked-compaction-run",
        stream: "compaction",
        data: { phase: "end", completed: true },
      });
    });

    await waitFor(() => expect(result.current.isCompacting).toBe(false));
  });

  it("clears a compaction flag when the run ends without a compaction end event", async () => {
    // A dropped end event must not latch the indicator on forever.
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:compaction-latch";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-1",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-1",
        stream: "compaction",
        data: { phase: "start" },
      });
    });
    await waitFor(() => expect(result.current.isCompacting).toBe(true));

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-1",
        stream: "lifecycle",
        data: { phase: "end" },
      });
    });

    await waitFor(() => expect(result.current.isCompacting).toBe(false));
  });

  it("does not bind batch siblings to a final-seam replacement run", async () => {
    const gateway = new MockGatewayClient();
    gateway.historyPayload = {
      messages: [],
      status: "running",
      activeRunId: null,
    };
    const sessionKey = "agent:test:aa:steer-batch-final-seam";
    seedPausedQueue(sessionKey, [
      { id: "batch-seam-first", text: "first interruption" },
      { id: "batch-seam-second", text: "second interruption" },
    ]);
    const splitLog = vi.spyOn(chatDebug, "log");

    try {
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );
      await waitFor(() => {
        expect(result.current.isLoadingHistory).toBe(false);
        expect(result.current.isRunning).toBe(true);
        expect(result.current.queuedCount).toBe(2);
      });

      act(() => {
        result.current.resumeQueue();
      });
      await waitFor(() => {
        expect(gateway.request.mock.calls.filter(([method]) => method === "chat.send"))
          .toHaveLength(2);
        expect(result.current.queuedMessages.every(
          (message) => message.status === "delivering",
        )).toBe(true);
      });

      // The final-seam follow-up starts under one batch member's stable client
      // ID. Its sibling targeted the old run too, so neither may bind to this
      // replacement run when its first tool frame supplies the run ID.
      act(() => {
        gateway.emit("session.tool", {
          sessionKey,
          runId: "batch-seam-first",
          stream: "tool",
          data: {
            phase: "start",
            name: "context_search",
            toolCallId: "replacement-run-tool",
          },
        });
        gateway.emit("agent", {
          sessionKey,
          runId: "batch-seam-first",
          stream: "assistant",
          data: {
            text: "replacement batch reply survives",
            delta: "replacement batch reply survives",
          },
        });
      });
      await waitFor(() => {
        expect(JSON.stringify(result.current.messages))
          .toContain("replacement batch reply survives");
      });

      act(() => {
        gateway.emit("session.message", {
          sessionKey,
          messageId: "batch-seam-second-user",
          messageSeq: 1,
          message: {
            role: "user",
            content: "second interruption",
            __playerOne: {
              id: "batch-seam-second-user",
              seq: 1,
              clientMessageId: "batch-seam-second",
            },
          },
        });
      });

      await waitFor(() => expect(result.current.queuedCount).toBe(1));
      expect(splitLog.mock.calls.some(
        ([, label]) => label === "stream-split-at-delivered-interruption",
      )).toBe(false);
      expect(JSON.stringify(result.current.messages))
        .toContain("replacement batch reply survives");
    } finally {
      splitLog.mockRestore();
    }
  });

  it("splits an adopted active run without a known run ID by generation", async () => {
    const gateway = new MockGatewayClient();
    gateway.historyPayload = {
      messages: [],
      status: "running",
      activeRunId: null,
    };
    const sessionKey = "agent:test:aa:adopted-run-generation";
    const splitLog = vi.spyOn(chatDebug, "log");

    try {
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );
      await waitFor(() => {
        expect(result.current.isLoadingHistory).toBe(false);
        expect(result.current.isRunning).toBe(true);
      });

      await act(async () => {
        await result.current.sendMessage("interrupt adopted run");
      });
      const sendCall = gateway.request.mock.calls.find(([method]) => method === "chat.send");
      const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
        ?.idempotencyKey;
      expect(idempotencyKey).toBeTruthy();

      act(() => {
        gateway.emit("session.message", {
          sessionKey,
          messageId: "adopted-run-user",
          messageSeq: 1,
          message: {
            role: "user",
            content: "interrupt adopted run",
            __playerOne: {
              id: "adopted-run-user",
              seq: 1,
              clientMessageId: idempotencyKey,
            },
          },
        });
      });

      await waitFor(() => expect(result.current.queuedCount).toBe(0));
      expect(splitLog.mock.calls.some(
        ([, label]) => label === "stream-split-at-delivered-interruption",
      )).toBe(true);
    } finally {
      splitLog.mockRestore();
    }
  });

  it("keeps an interruption bound when an adopted run later gains its stable ID", async () => {
    const gateway = new MockGatewayClient();
    gateway.historyPayload = {
      messages: [],
      status: "running",
      activeRunId: null,
    };
    const sessionKey = "agent:test:aa:adopted-run-stable-id";
    const splitLog = vi.spyOn(chatDebug, "log");

    try {
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );
      await waitFor(() => {
        expect(result.current.isLoadingHistory).toBe(false);
        expect(result.current.isRunning).toBe(true);
      });

      await act(async () => {
        await result.current.sendMessage("interrupt before the run ID arrives");
      });
      const sendCall = gateway.request.mock.calls.find(([method]) => method === "chat.send");
      const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
        ?.idempotencyKey;
      expect(idempotencyKey).toBeTruthy();

      // The first mirrored tool frame names the already-adopted run. It must
      // not turn the pending steer into an unrelated generation.
      act(() => {
        gateway.emit("session.tool", {
          sessionKey,
          runId: "adopted-stable-run",
          stream: "tool",
          data: {
            phase: "start",
            name: "context_search",
            toolCallId: "before-stable-id-ack",
          },
        });
      });
      await waitFor(() => {
        expect(JSON.stringify(result.current.messages)).toContain("before-stable-id-ack");
      });

      act(() => {
        gateway.emit("session.message", {
          sessionKey,
          messageId: "adopted-stable-user",
          messageSeq: 1,
          message: {
            role: "user",
            content: "interrupt before the run ID arrives",
            __playerOne: {
              id: "adopted-stable-user",
              seq: 1,
              clientMessageId: idempotencyKey,
            },
          },
        });
      });

      await waitFor(() => expect(result.current.queuedCount).toBe(0));
      expect(splitLog.mock.calls.some(
        ([, label]) => label === "stream-split-at-delivered-interruption",
      )).toBe(true);

      act(() => {
        gateway.emit("agent", {
          sessionKey,
          runId: "adopted-stable-run",
          stream: "assistant",
          data: {
            text: "reply after the durable interruption",
            delta: "reply after the durable interruption",
          },
        });
      });
      await waitFor(() => {
        expect(JSON.stringify(result.current.messages.at(-1)?.content))
          .toContain("reply after the durable interruption");
      });
      expect(JSON.stringify(result.current.messages.at(-1)?.content))
        .not.toContain("before-stable-id-ack");
    } finally {
      splitLog.mockRestore();
    }
  });

  it("settles a delivering steer from its durable transcript push", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:durable-steer-ack";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "active-run",
      });
    });
    await act(async () => {
      await result.current.sendMessage("durably acknowledged update");
    });

    const sendCall = gateway.request.mock.calls.find(([method]) => method === "chat.send");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();
    expect(sendCall?.[1]).toMatchObject({
      message: "durably acknowledged update",
    });
    expect((sendCall?.[1] as { message?: string } | undefined)?.message).not.toContain("clientId");
    expect(result.current.queuedMessages[0]?.status).toBe("delivering");

    const durableMessage = {
      role: "user",
      content: "durably acknowledged update",
      timestamp: Date.now(),
      __playerOne: {
        id: "durable-steer-message",
        seq: 1,
        clientMessageId: idempotencyKey,
      },
    };
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "provisional-steer-message",
        message: {
          role: "user",
          content: "durably acknowledged update",
          timestamp: Date.now(),
          __playerOne: { clientMessageId: idempotencyKey },
        },
      });
    });

    // Persistence notifications without a transcript sequence are provisional.
    // Keep the single local delivery row and do not paint a second chat row.
    expect(result.current.queuedCount).toBe(1);
    expect(result.current.queuedMessages[0]?.status).toBe("delivering");
    expect(JSON.stringify(result.current.messages)).not.toContain("durably acknowledged update");

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-steer-message",
        messageSeq: 1,
        message: durableMessage,
      });
    });

    await waitFor(() => {
      expect(result.current.queuedCount).toBe(0);
    });
    expect(JSON.stringify(result.current.messages).match(/durably acknowledged update/g)).toHaveLength(1);

    // The compatibility steer-state event and a replayed durable push are both
    // idempotent once the persisted row has acknowledged the client item.
    act(() => {
      gateway.emit("chat", { runId: idempotencyKey, sessionKey, state: "steered" });
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-steer-message",
        messageSeq: 1,
        message: durableMessage,
      });
    });
    expect(result.current.queuedCount).toBe(0);
    expect(JSON.stringify(result.current.messages).match(/durably acknowledged update/g)).toHaveLength(1);
  });

  it("splits the live assistant activity overlay at a durably delivered interruption", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:stream-boundary-after-steer";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "assistant",
        data: {
          text: "pre-interruption reasoning",
          delta: "pre-interruption reasoning",
        },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "tool",
        data: {
          phase: "start",
          name: "context_search",
          toolCallId: "pre-interruption-tool",
        },
      });
    });

    await act(async () => {
      await result.current.sendMessage("change direction now");
    });
    const steerCall = gateway.request.mock.calls.find(([method]) => method === "chat.send");
    const idempotencyKey = (steerCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "pre-interruption-assistant",
        messageSeq: 1,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "pre-interruption reasoning" },
            {
              type: "tool_use",
              id: "pre-interruption-tool",
              name: "context_search",
              input: {},
            },
          ],
          timestamp: Date.now(),
          __playerOne: { id: "pre-interruption-assistant", seq: 1 },
        },
      });
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-interruption",
        messageSeq: 2,
        message: {
          role: "user",
          content: "change direction now",
          timestamp: Date.now(),
          __playerOne: {
            id: "durable-interruption",
            seq: 2,
            clientMessageId: idempotencyKey,
          },
        },
      });
    });

    expect(result.current.queuedCount).toBe(0);
    expect(result.current.messages.map((message) => message.role)).toEqual([
      "assistant",
      "user",
    ]);

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "assistant",
        data: { text: "new direction", delta: "new direction" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "tool",
        data: {
          phase: "start",
          name: "skills_load",
          toolCallId: "post-interruption-tool",
        },
      });
    });

    await waitFor(() => {
      expect(JSON.stringify(result.current.messages.at(-1)?.content)).toContain("new direction");
    });
    const messages = result.current.messages;
    expect(messages.map((message) => message.role)).toEqual([
      "assistant",
      "user",
      "assistant",
    ]);
    expect(JSON.stringify(messages.at(-1)?.content)).toContain("post-interruption-tool");
    expect(JSON.stringify(messages.at(-1)?.content)).not.toContain("pre-interruption-tool");
    expect(JSON.stringify(messages.at(-1)?.content)).not.toContain("pre-interruption reasoning");
  });

  // T-7c1e4a9d2b53: Frank types while the agent is still replying. The run
  // ends before its next seam, so the runtime requeues his message as the next
  // turn, which waits in its lane: sessions.changed says the session is queued.
  // Adopting that kept the ended reply's overlay and bumped the stream
  // generation, so the end's own clear was skipped. When his message's row
  // landed, the overlay drew the finished reply again below it, still on
  // "Mulling it over", until the queued turn started. D-9066fcf92eac: when the
  // run ends, the server's history replaces the streamed message.
  it("shows an interrupted reply once when the interruption becomes the queued next turn (T-7c1e4a9d2b53)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:interrupt-queued-next-turn";
    const answer = "The reply Frank interrupted.";
    gateway.historyPayload = {
      ...gateway.historyPayload,
      messages: [{ role: "user", content: "first question", __playerOne: { id: "u-1", seq: 1 } }],
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "start" } });
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "assistant", data: { text: answer, delta: answer } });
    });
    await waitFor(() => expect(JSON.stringify(result.current.messages)).toContain(answer));

    // He types while it is still replying: the web chat steers it into the run.
    await act(async () => {
      await result.current.sendMessage("actually, change of plan");
    });
    const steerCall = gateway.request.mock.calls.find(([method]) => method === "chat.send");
    const idempotencyKey = (steerCall?.[1] as { idempotencyKey?: string } | undefined)?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();

    const assistantRow = {
      role: "assistant",
      content: [{ type: "text", text: answer }],
      __playerOne: { id: "a-1", seq: 2 },
    };
    const interruption = {
      role: "user",
      content: "actually, change of plan",
      __playerOne: { id: "u-2", seq: 3, clientMessageId: idempotencyKey },
    };
    // The run ends before its next seam; its end sync is slower than the
    // queued frame for the requeued message.
    const historyReady = deferred();
    gateway.historyPageGate = historyReady.promise;
    gateway.historyPayload = {
      ...gateway.historyPayload,
      queuedRunPending: true,
      messages: [gateway.historyPayload.messages[0], assistantRow],
    };
    act(() => {
      gateway.emit("session.message", { sessionKey, messageId: "a-1", messageSeq: 2, message: assistantRow });
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "end" } });
      gateway.emit("sessions.changed", {
        sessionKey,
        sessionActivity: { state: "queued", active: true, activeRunId: null },
      });
    });
    await act(async () => {
      historyReady.resolve();
      await historyReady.promise;
    });
    gateway.historyPageGate = null;
    await waitFor(() => expect(gateway.historyPageRequestsInFlight).toBe(0));

    // His message's row lands; the queued turn has not started yet.
    act(() => {
      gateway.emit("session.message", { sessionKey, messageId: "u-2", messageSeq: 3, message: interruption });
    });
    await waitFor(() => expect(JSON.stringify(result.current.messages)).toContain("actually, change of plan"));

    const copies = result.current.messages.filter(
      (m) => m.role === "assistant" && JSON.stringify(m.content).includes(answer),
    );
    expect(copies).toHaveLength(1);
    expect(copies[0].messageId).toBe("a-1");
    const lastUser = result.current.messages.map((m) => m.role).lastIndexOf("user");
    expect(
      result.current.messages.slice(lastUser + 1).filter((m) => JSON.stringify(m.content).includes(answer)),
    ).toHaveLength(0);
  });

  // Hawk's review of #173: the fresh overlay must not drop a reply whose
  // durable row this tab has not seen. The row was never pushed (a push can be
  // dropped), so only the end's cursor repair brings it, and the queued frame's
  // new generation discards that repair. A second viewer has no send of its
  // own, so nothing else asks again while the queued turn waits.
  it("still lands an unpushed finished reply when the next turn is queued (T-7c1e4a9d2b53)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:interrupt-queued-unpushed";
    const answer = "A reply this tab never had pushed.";
    const opening = { role: "user", content: "first question", __playerOne: { id: "u-1", seq: 1 } };
    gateway.historyPayload = { ...gateway.historyPayload, messages: [opening] };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "start" } });
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "assistant", data: { text: answer, delta: answer } });
    });
    await waitFor(() => expect(JSON.stringify(result.current.messages)).toContain(answer));

    const historyReady = deferred();
    gateway.historyPageGate = historyReady.promise;
    gateway.historyPayload = {
      ...gateway.historyPayload,
      queuedRunPending: true,
      messages: [
        opening,
        { role: "assistant", content: [{ type: "text", text: answer }], __playerOne: { id: "a-1", seq: 2 } },
      ],
    };
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-1", stream: "lifecycle", data: { phase: "end" } });
      gateway.emit("sessions.changed", {
        sessionKey,
        sessionActivity: { state: "queued", active: true, activeRunId: null },
      });
    });
    await act(async () => {
      historyReady.resolve();
      await historyReady.promise;
    });
    gateway.historyPageGate = null;
    await waitFor(() => expect(gateway.historyPageRequestsInFlight).toBe(0));

    // The queued turn has not started; the finished reply is there, once.
    await waitFor(() => {
      const copies = result.current.messages.filter(
        (m) => m.role === "assistant" && JSON.stringify(m.content).includes(answer),
      );
      expect(copies).toHaveLength(1);
      expect(copies[0].messageId).toBe("a-1");
    }, { timeout: 2_000 });
  });

  // T-dup-midturn (repro only): the reply's last text frame is held by the
  // gateway's 150 ms text coalescer, which flushes ahead of agent frames but
  // not ahead of session.message pushes. Pi drains a mid-turn message right
  // at the end of a text-only reply, so the reply's durable row and the
  // message's sequenced row can reach the browser before that held frame.
  // The split at the delivered interruption clears the overlay; the late
  // frame then rebuilds it with the ended reply's text, below the message.
  it("does not redraw a finished reply below a mid-turn message from a late text frame (T-dup-midturn)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:dup-midturn-late-frame";
    const reply = "Yes. Our plans and decisions are all in the arc repos now.";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", { sessionKey, runId: "active-run", stream: "lifecycle", data: { phase: "start" } });
      gateway.emit("agent", { sessionKey, runId: "active-run", stream: "assistant", data: { text: "Yes. Our plans", delta: "Yes. Our plans" } });
    });
    await act(async () => {
      await result.current.sendMessage("can you collect any stuff");
    });
    const steerCall = gateway.request.mock.calls.find(([method]) => method === "chat.send");
    const idempotencyKey = (steerCall?.[1] as { idempotencyKey?: string } | undefined)?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();

    // The durable rows, 3 ms apart on mai (seq 10039, 10040), go out first.
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "reply",
        messageSeq: 1,
        message: { role: "assistant", content: [{ type: "text", text: reply }], __playerOne: { id: "reply", seq: 1 } },
      });
      gateway.emit("session.message", {
        sessionKey,
        messageId: "interruption",
        messageSeq: 2,
        message: {
          role: "user",
          content: "can you collect any stuff",
          __playerOne: { id: "interruption", seq: 2, clientMessageId: idempotencyKey },
        },
      });
    });
    expect(result.current.messages.map((m) => m.role)).toEqual(["assistant", "user"]);

    // The coalescer's held frame for the ended reply arrives last.
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "active-run", stream: "assistant", data: { text: reply, delta: reply.slice("Yes. Our plans".length) } });
    });
    // The text animation redraws a late frame over several frames: give it time,
    // and look for the reply's opening words, not its whole text.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    });
    const lastUser = result.current.messages.map((m) => m.role).lastIndexOf("user");
    const redrawn = result.current.messages.slice(lastUser + 1).filter((m) => JSON.stringify(m.content).includes("Yes. Our plans"));
    expect(redrawn).toHaveLength(0);
  });

  // T-50c00f0f7f3d: a send the page did not tag as a steer (here a shared
  // chat's, which goes through the session-input door mid-run) got no overlay
  // split when its durable row landed, so the finished reply drew again below
  // it whatever order the frames came in. This is the gateway's order once it
  // flushes held text before session.message (#194): the whole reply's frame
  // first, then its row, then the message's row.
  const hostedMidTurn = async (overlayText: string, durableReply: string | null) => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:a2a:0123456789abcdef";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test", hostedChat: true }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "their-run", stream: "lifecycle", data: { phase: "start" } });
      gateway.emit("agent", { sessionKey, runId: "their-run", stream: "assistant", data: { text: overlayText, delta: overlayText } });
    });
    await act(async () => {
      await result.current.sendMessage("can you collect any stuff");
    });
    const append = gateway.request.mock.calls.find(([method]) => method === "chat.appendMessage");
    const idempotencyKey = (append?.[1] as { idempotencyKey?: string } | undefined)?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();
    act(() => {
      if (durableReply) {
        gateway.emit("session.message", {
          sessionKey,
          messageId: "reply",
          messageSeq: 1,
          message: { role: "assistant", content: [{ type: "text", text: durableReply }], __playerOne: { id: "reply", seq: 1 } },
        });
      }
      gateway.emit("session.message", {
        sessionKey,
        messageId: "interruption",
        messageSeq: 2,
        message: {
          role: "user",
          content: "can you collect any stuff",
          __playerOne: { id: "interruption", seq: 2, clientMessageId: idempotencyKey },
        },
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    const lastUser = result.current.messages.map((m) => m.role).lastIndexOf("user");
    return result.current.messages.slice(lastUser + 1).map((m) => JSON.stringify(m.content));
  };

  it("does not redraw a finished reply below a mid-turn message the page did not tag as a steer (T-50c00f0f7f3d)", async () => {
    const reply = "Yes. Our plans and decisions are all in the arc repos now.";
    const below = await hostedMidTurn(reply, reply);
    expect(below.filter((content) => content.includes("Yes. Our plans"))).toHaveLength(0);
  });

  it("keeps live text that is not durable yet when an untagged mid-turn message lands (T-50c00f0f7f3d)", async () => {
    const below = await hostedMidTurn("Still checking the arc repos", null);
    expect(below.filter((content) => content.includes("Still checking the arc repos"))).toHaveLength(1);
  });

  // mai, 24 Nov 2026 08:49: a teammate's message was drained into the running
  // turn 4 ms after the reply's row (seq 11894, 11895). The page did not send
  // it, so no pending send was acknowledged and the overlay never split: the
  // merge drew the finished reply again below the teammate's row until the
  // turn's next assistant row, about 10 s later.
  const teammateMidTurn = async (
    overlayText: string,
    durableReply: string | null,
    lateFrame: string | null = null,
  ) => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:teammate-midturn";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "active-run", stream: "lifecycle", data: { phase: "start" } });
      gateway.emit("agent", { sessionKey, runId: "active-run", stream: "assistant", data: { text: overlayText, delta: overlayText } });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    act(() => {
      if (durableReply) {
        gateway.emit("session.message", {
          sessionKey,
          messageId: "reply",
          messageSeq: 1,
          message: { role: "assistant", content: [{ type: "text", text: durableReply }], __playerOne: { id: "reply", seq: 1 } },
        });
      }
      gateway.emit("session.message", {
        sessionKey,
        messageId: "teammate-row",
        messageSeq: 2,
        message: {
          role: "user",
          content: "Lyra: #209 merged at 08:51.",
          __playerOne: { id: "teammate-row", seq: 2, clientMessageId: "teammate:toolu_example" },
        },
      });
      if (lateFrame) {
        gateway.emit("agent", { sessionKey, runId: "active-run", stream: "assistant", data: { text: lateFrame, delta: "" } });
      }
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    });
    expect(result.current.isRunning).toBe(true);
    const lastUser = result.current.messages.map((m) => m.role).lastIndexOf("user");
    return result.current.messages.slice(lastUser + 1).map((m) => JSON.stringify(m.content));
  };

  it("does not redraw a finished reply below a teammate's message drained into the turn (T-50c00f0f7f3d)", async () => {
    const reply = "No, not yet. At 08:34 you said that was fine.";
    const below = await teammateMidTurn(reply, reply);
    expect(below.filter((content) => content.includes("No, not yet"))).toHaveLength(0);
  });

  it("does not redraw it from a late held frame after a teammate's message either (T-50c00f0f7f3d)", async () => {
    const reply = "No, not yet. At 08:34 you said that was fine.";
    const below = await teammateMidTurn("No, not yet.", reply, reply);
    expect(below.filter((content) => content.includes("No, not yet"))).toHaveLength(0);
  });

  it("keeps live text that is not durable yet when a teammate's message lands (T-50c00f0f7f3d)", async () => {
    const below = await teammateMidTurn("Still checking the arc repos", null);
    expect(below.filter((content) => content.includes("Still checking the arc repos"))).toHaveLength(1);
  });

  it("keeps a completed live tool result when the durable call arrives first", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:durable-tool-call-before-result";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "tool",
        data: {
          phase: "start",
          name: "context_search",
          toolCallId: "completed-tool",
          args: { query: "tool ordering" },
        },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "tool",
        data: {
          phase: "result",
          name: "context_search",
          toolCallId: "completed-tool",
          result: "search complete",
        },
      });
    });

    await waitFor(() => {
      expect(JSON.stringify(result.current.messages)).toContain("search complete");
    });

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-tool-call",
        messageSeq: 1,
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "completed-tool",
              name: "context_search",
              arguments: { query: "tool ordering" },
            },
          ],
          timestamp: Date.now(),
          __playerOne: { id: "durable-tool-call", seq: 1 },
        },
      });
    });

    await waitFor(() => {
      const durable = result.current.messages.find(
        (message) => message.messageId === "durable-tool-call",
      );
      expect(JSON.stringify(durable?.content)).toContain("search complete");
    });

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-tool-result",
        messageSeq: 2,
        message: {
          role: "toolResult",
          toolCallId: "completed-tool",
          toolName: "context_search",
          content: "search complete",
          timestamp: Date.now(),
          __playerOne: { id: "durable-tool-result", seq: 2 },
        },
      });
    });

    await waitFor(() => {
      const durableCall = result.current.messages.find(
        (message) => message.messageId === "durable-tool-call",
      );
      expect(durableCall?.content).toHaveLength(1);
      expect(result.current.messages).toContainEqual(
        expect.objectContaining({
          role: "toolResult",
          toolCallId: "completed-tool",
        }),
      );
    });
  });

  it("keeps one arrival timestamp while a streaming tool reply changes", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:stable-streaming-arrival";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "tool",
        data: {
          phase: "start",
          name: "audio_say",
          toolCallId: "stable-audio-tool",
          args: { text: "A short spoken answer." },
        },
      });
    });

    await waitFor(() => {
      expect(JSON.stringify(result.current.messages)).toContain("stable-audio-tool");
    });
    const createdAt = result.current.messages.at(-1)?.createdAt;
    expect(createdAt).toBeInstanceOf(Date);

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "tool",
        data: {
          phase: "result",
          name: "audio_say",
          toolCallId: "stable-audio-tool",
          result: "voice/audio/reply.mp3",
        },
      });
    });

    await waitFor(() => {
      expect(JSON.stringify(result.current.messages)).toContain("voice/audio/reply.mp3");
    });
    expect(result.current.messages.at(-1)?.createdAt).toBe(createdAt);
  });

  it("marks a live tool complete even when its result has no payload", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:empty-tool-result";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "tool",
        data: {
          phase: "start",
          name: "empty_result_tool",
          toolCallId: "empty-result-tool",
        },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "active-run",
        stream: "tool",
        data: {
          phase: "result",
          name: "empty_result_tool",
          toolCallId: "empty-result-tool",
        },
      });
    });

    await waitFor(() => {
      expect(result.current.messages[0]?.content).toEqual([
        expect.objectContaining({
          type: "tool_use",
          id: "empty-result-tool",
        }),
        expect.objectContaining({
          type: "tool_result",
          tool_use_id: "empty-result-tool",
          content: "",
        }),
      ]);
    });
  });

  it("renders session-scoped recovery tools live and deduplicates the agent mirror", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:restart-recovery-tools";
    const runId = "interrupted-run:gateway-restart";
    const onToolComplete = vi.fn();
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test", onToolComplete }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const startFrame = {
      sessionKey,
      runId,
      seq: 7,
      stream: "tool",
      data: {
        phase: "start",
        name: "audio_say",
        toolCallId: "recovery-audio",
        args: { text: "Four." },
      },
    };
    const resultFrame = {
      sessionKey,
      runId,
      seq: 8,
      stream: "tool",
      data: {
        phase: "result",
        name: "audio_say",
        toolCallId: "recovery-audio",
        result: "voice/audio/four.mp3",
      },
    };

    act(() => {
      gateway.emit("sessions.changed", { sessionKey, phase: "start", runId });
      gateway.emit("session.tool", startFrame);
      gateway.emit("session.tool", resultFrame);
    });

    await waitFor(() => {
      expect(result.current.messages[0]?.content).toEqual([
        expect.objectContaining({
          type: "tool_use",
          id: "recovery-audio",
        }),
        expect.objectContaining({
          type: "tool_result",
          tool_use_id: "recovery-audio",
          content: "voice/audio/four.mp3",
        }),
      ]);
    });
    expect(onToolComplete).toHaveBeenCalledTimes(1);

    act(() => {
      gateway.emit("agent", startFrame);
      gateway.emit("agent", resultFrame);
    });

    expect(onToolComplete).toHaveBeenCalledTimes(1);
    const rendered = JSON.stringify(result.current.messages);
    expect(rendered.match(/"type":"tool_use"/g)).toHaveLength(1);
    expect(rendered.match(/"type":"tool_result"/g)).toHaveLength(1);
  });

  it("repairs an unsequenced delivering push through the bounded cursor delta", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:unsequenced-steer-repair";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "active-run",
      });
    });
    await act(async () => {
      await result.current.sendMessage("repair my durable sequence");
    });

    const sendCall = gateway.request.mock.calls.find(([method]) => method === "chat.send");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();
    gateway.historyPayload = {
      ...gateway.historyPayload,
      messages: [
        {
          role: "user",
          content: "repair my durable sequence",
          timestamp: Date.now(),
          __playerOne: {
            id: "repaired-steer-message",
            seq: 1,
            clientMessageId: idempotencyKey,
          },
        },
      ],
    };

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "repaired-steer-message",
        message: {
          role: "user",
          content: "repair my durable sequence",
          timestamp: Date.now(),
          __playerOne: { clientMessageId: idempotencyKey },
        },
      });
    });

    expect(result.current.queuedCount).toBe(1);
    expect(result.current.queuedMessages[0]?.status).toBe("delivering");
    expect(JSON.stringify(result.current.messages)).not.toContain("repair my durable sequence");

    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(JSON.stringify(result.current.messages).match(/repair my durable sequence/g)).toHaveLength(1);
    expect(gateway.request).toHaveBeenCalledWith(
      "chat.history.page",
      expect.objectContaining({ sessionKey, after: 0 }),
    );
  });

  it("settles a delivering steer from a cursor repair when its push is dropped", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:dropped-steer-push";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.history.page",
        expect.objectContaining({ sessionKey }),
      );
    });

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "active-run",
      });
    });
    await act(async () => {
      await result.current.sendMessage("recover dropped push");
    });

    const sendCall = gateway.request.mock.calls.find(([method]) => method === "chat.send");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(idempotencyKey).toBeTruthy();
    gateway.historyPayload = {
      ...gateway.historyPayload,
      messages: [
        {
          role: "user",
          content: "recover dropped push",
          timestamp: Date.now(),
          __playerOne: {
            id: "recovered-steer",
            seq: 1,
            clientMessageId: idempotencyKey,
          },
        },
      ],
    };

    // No session.message event is emitted. The lightweight routing signal
    // wakes the bounded cursor repair, which finds the durable row and acks it.
    act(() => {
      gateway.emit("chat", { runId: idempotencyKey, sessionKey, state: "steered" });
    });

    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(JSON.stringify(result.current.messages).match(/recover dropped push/g)).toHaveLength(1);
  });

  it("steers during the run; Stop parks the delivering message and pauses the queue", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-2";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "run-1",
      });
    });

    await act(async () => {
      await result.current.sendMessage("after stop");
    });

    // The mid-run send is steered into the running turn immediately.
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ message: expect.stringContaining("after stop") }),
      );
    });
    expect(result.current.queuedCount).toBe(1);
    expect(result.current.queuedMessages[0]?.status).toBe("delivering");

    await act(async () => {
      await result.current.cancelRun();
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith("chat.abort", expect.anything());
    });

    // Stop deliberately preserves the undrained steer as a paused local row.
    // It must not auto-restart as a fresh agent run.
    expect(result.current.queuedCount).toBe(1);
    expect(result.current.queuedMessages[0]?.status).toBeUndefined();
    expect(result.current.isQueuePaused).toBe(true);
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("after stop") }),
    );
  });

  it("always pauses the queue when Stop is pressed", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:stop-always-pauses";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "run-with-empty-queue",
      });
    });
    await act(async () => {
      await result.current.cancelRun();
    });

    expect(result.current.queuedCount).toBe(0);
    expect(result.current.isQueuePaused).toBe(true);
  });

  it("treats a deliberate new send as resuming a paused queue", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-3";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      result.current.pauseQueue();
    });

    expect(result.current.isQueuePaused).toBe(true);

    await act(async () => {
      await result.current.sendMessage("send later");
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("send later") }),
      );
    });

    expect(result.current.isQueuePaused).toBe(false);
    expect(result.current.queuedCount).toBe(0);
    expect(JSON.stringify(result.current.messages)).toContain("send later");

    const sendCall = gateway.request.mock.calls.find(([method]) => method === "agent");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-resumed-message",
        messageSeq: 1,
        message: {
          role: "user",
          content: "send later",
          timestamp: Date.now(),
          __playerOne: {
            id: "durable-resumed-message",
            seq: 1,
            clientMessageId: idempotencyKey,
          },
        },
      });
    });
    await waitFor(() => expect(result.current.queuedCount).toBe(0));
  });

  it("reorders queued messages before resuming", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-4";
    seedPausedQueue(sessionKey, [
      { id: "queue-first", text: "first" },
      { id: "queue-second", text: "second" },
    ]);
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    const [firstQueued, secondQueued] = result.current.queuedMessages;
    expect(firstQueued).toBeDefined();
    expect(secondQueued).toBeDefined();

    act(() => {
      result.current.moveQueuedMessage(secondQueued!.id, firstQueued!.id);
      result.current.resumeQueue();
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("second") }),
      );
    });
  });

  it("restores queued messages from local storage", async () => {
    const sessionKey = "agent:test:aa:session-5";
    seedPausedQueue(sessionKey, [{ id: "persisted-row", text: "persist me" }]);

    const secondGateway = new MockGatewayClient();
    const secondRender = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(secondGateway) },
    );

    expect(secondRender.result.current.queuedCount).toBe(1);
    expect(secondRender.result.current.isQueuePaused).toBe(true);

    act(() => {
      secondRender.result.current.resumeQueue();
    });

    await waitFor(() => {
      expect(secondGateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("persist me") }),
      );
    });
  });

  it("stamps legacy outbox rows and prunes rows older than 30 days across chats", async () => {
    const activeSessionKey = "agent:test:aa:retention-active";
    const storedSessionKey = "agent:test:aa:retention-stored";
    const now = Date.now();
    window.localStorage.setItem(
      `player-one:chat-queue:${storedSessionKey}`,
      JSON.stringify({
        version: 1,
        paused: true,
        editingId: "expired-row",
        pending: [
          {
            id: "expired-row",
            sessionKey: storedSessionKey,
            text: "older than a month",
            createdAt: now - (30 * 24 * 60 * 60 * 1000) - 1,
          },
          {
            id: "legacy-row",
            sessionKey: storedSessionKey,
            text: "age unknown, keep safely",
          },
        ],
      }),
    );

    const gateway = new MockGatewayClient();
    renderHook(
      () => useChatSync(activeSessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => {
      const stored = JSON.parse(
        window.localStorage.getItem(`player-one:chat-queue:${storedSessionKey}`) ?? "{}",
      ) as {
        editingId?: string | null;
        pending?: Array<{ id?: string; createdAt?: number }>;
      };
      expect(stored.pending).toHaveLength(1);
      expect(stored.pending?.[0]).toMatchObject({
        id: "legacy-row",
        createdAt: expect.any(Number),
      });
      expect(stored.editingId).toBeNull();
    });
  });

  it("restores a persisted session-settings boundary until the next message", async () => {
    const sessionKey = "agent:test:aa:persisted-settings-boundary";
    window.localStorage.setItem(
      `player-one:chat-queue:${sessionKey}`,
      JSON.stringify({
        version: 1,
        paused: true,
        pending: [{
          kind: "session-settings",
          id: "persisted-settings-row",
          sessionKey,
          patch: { model: "anthropic/claude-sonnet-4-6" },
        }],
      }),
    );
    const applyQueuedSessionSettings = vi.fn(async () => true);
    const gateway = new MockGatewayClient();
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test", applyQueuedSessionSettings }),
      { wrapper: createWrapper(gateway) },
    );

    expect(result.current.queuedMessages).toEqual([{
      kind: "session-settings",
      id: "persisted-settings-row",
      patch: { model: "anthropic/claude-sonnet-4-6" },
      status: undefined,
    }]);

    act(() => {
      result.current.resumeQueue();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(applyQueuedSessionSettings).not.toHaveBeenCalled();
    expect(result.current.queuedCount).toBe(1);

    await act(async () => {
      await result.current.sendMessage("continue with the restored model");
    });

    await waitFor(() => {
      expect(applyQueuedSessionSettings).toHaveBeenCalledWith(sessionKey, {
        model: "anthropic/claude-sonnet-4-6",
      });
      expect(result.current.queuedCount).toBe(0);
      expect(JSON.stringify(result.current.messages))
        .toContain("continue with the restored model");
    });

    const sendCall = gateway.request.mock.calls.find(([method]) => method === "agent");
    const idempotencyKey = (sendCall?.[1] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-settings-message",
        messageSeq: 1,
        message: {
          role: "user",
          content: "continue with the restored model",
          timestamp: Date.now(),
          __playerOne: {
            id: "durable-settings-message",
            seq: 1,
            clientMessageId: idempotencyKey,
          },
        },
      });
    });
    await waitFor(() => expect(result.current.queuedCount).toBe(0));
  });

  it("keeps the thread active after tools_load while the automatic continuation is pending", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-tools-load";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "tool",
        data: { phase: "start", name: "tools_load", toolCallId: "tool-load-1" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "tool",
        data: {
          phase: "end",
          name: "tools_load",
          toolCallId: "tool-load-1",
          result: { status: "ok", autoBump: { scheduled: true } },
        },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "lifecycle",
        data: { phase: "end" },
      });
    });

    await waitFor(() => {
      expect(result.current.isRunning).toBe(true);
    });

    await act(async () => {
      await result.current.sendMessage("do this after continuation");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("do this after continuation") }),
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "run-continuation",
      });
    });

    expect(result.current.isRunning).toBe(true);

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "end",
        runId: "run-continuation",
      });
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("do this after continuation") }),
      );
    });
  });

  // Regression (2026-07-10, runId c872180e...): an attempt-level failover error
  // is tagged fallbackPending by the runtime -- the model-fallback loop retries
  // under the SAME runId. The UI used to treat it as terminal, painting a false
  // error card and stopping the spinner between attempts.
  describe("fallbackPending attempt-level errors", () => {
    it("keeps the fallback stream below an existing model-change boundary", async () => {
      const gateway = new MockGatewayClient();
      const sessionKey = "agent:test:aa:session-fallback-boundary";
      gateway.historyPayload = {
        messages: [
          {
            role: "assistant",
            content: "Response from the first model.",
            model: "first-model",
            __playerOne: { id: "before-fallback", seq: 1 },
          },
          {
            role: "system",
            content: "Model change",
            __playerOne: {
              id: "fallback-boundary",
              seq: 2,
              kind: "model_change",
              provider: "anthropic",
              modelId: "fallback-model",
            },
          },
        ],
        status: null,
        activeRunId: null,
      };
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );

      await waitFor(() => {
        expect(result.current.isLoadingHistory).toBe(false);
        expect(result.current.messages.map((message) => message.role)).toEqual([
          "assistant",
          "system",
        ]);
      });

      act(() => {
        gateway.emit("agent", {
          sessionKey,
          runId: "fallback-run",
          stream: "lifecycle",
          data: { phase: "start" },
        });
        gateway.emit("agent", {
          sessionKey,
          runId: "fallback-run",
          stream: "assistant",
          data: { text: "Response from the fallback model." },
        });
      });

      await waitFor(() => {
        expect(result.current.messages.map((message) => message.role)).toEqual([
          "assistant",
          "system",
          "assistant",
        ]);
        expect(JSON.stringify(result.current.messages[0].content)).not.toContain(
          "fallback model",
        );
        expect(JSON.stringify(result.current.messages[2].content)).toContain(
          "fallback model",
        );
      });
    });

    it("keeps the run active and injects no error card", async () => {
      const gateway = new MockGatewayClient();
      const sessionKey = "agent:test:aa:session-fallback-pending";
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );

      act(() => {
        gateway.emit("agent", {
          sessionKey,
          runId: "run-fp",
          stream: "lifecycle",
          data: { phase: "start" },
        });
      });
      await waitFor(() => {
        expect(result.current.isRunning).toBe(true);
      });

      // Attempt 1 fails post-prompt; a configured fallback retries next.
      act(() => {
        gateway.emit("agent", {
          sessionKey,
          runId: "run-fp",
          stream: "lifecycle",
          data: {
            phase: "error",
            error: '403 "The model grok-4.5 is not available in your region."',
            fallbackPending: true,
          },
        });
      });

      expect(result.current.isRunning).toBe(true);
      expect(
        result.current.messages.some((m) =>
          JSON.stringify(m.content ?? "").includes("not available in your region"),
        ),
      ).toBe(false);

      // The fallback candidate re-starts under the same runId and ends cleanly.
      act(() => {
        gateway.emit("agent", {
          sessionKey,
          runId: "run-fp",
          stream: "lifecycle",
          data: { phase: "start" },
        });
        gateway.emit("agent", {
          sessionKey,
          runId: "run-fp",
          stream: "lifecycle",
          data: { phase: "end" },
        });
      });
      await waitFor(() => {
        expect(result.current.isRunning).toBe(false);
      });
    });

    it("finalizes on the run-level error and waits for its durable transcript row", async () => {
      const gateway = new MockGatewayClient();
      const sessionKey = "agent:test:aa:session-fallback-final-error";
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );

      act(() => {
        gateway.emit("agent", {
          sessionKey,
          runId: "run-final",
          stream: "lifecycle",
          data: { phase: "start" },
        });
      });
      await waitFor(() => {
        expect(result.current.isRunning).toBe(true);
      });

      act(() => {
        gateway.emit("session.message", {
          sessionKey,
          messageId: "failed-user-turn",
          messageSeq: 1,
          message: {
            role: "user",
            content: "test fallback durability",
            timestamp: Date.now(),
            __playerOne: { id: "failed-user-turn", seq: 1 },
          },
        });
        gateway.emit("agent", {
          sessionKey,
          runId: "run-final",
          stream: "lifecycle",
          data: {
            phase: "error",
            error: "All models failed (2): xai/grok-4.5: 403 (model_not_found) | openai/gpt-5.2: rate limited (rate_limit)",
          },
        });
      });

      await waitFor(() => {
        expect(result.current.isRunning).toBe(false);
      });
      expect(result.current.messages.some((message) => message.messageId?.startsWith("error:"))).toBe(false);
      expect(JSON.stringify(result.current.messages)).not.toContain("All models failed (2)");

      act(() => {
        gateway.emit("session.message", {
          sessionKey,
          messageId: "durable-run-error",
          messageSeq: 2,
          message: {
            role: "user",
            content: "[system] All models failed (2)",
            timestamp: Date.now(),
            playerOneSystem: {
              type: "api-error",
              severity: "error",
              forwardToModel: true,
              data: { runId: "run-final", rawError: "All models failed (2)" },
            },
            __playerOne: { id: "durable-run-error", seq: 2 },
          },
        });
      });

      await waitFor(() => {
        expect(result.current.messages.map((message) => message.messageId)).toEqual([
          "failed-user-turn",
          "durable-run-error",
        ]);
      });
      expect(result.current.messages[1]?.system).toMatchObject({
        type: "api-error",
        data: { runId: "run-final" },
      });
      expect(JSON.stringify(result.current.messages[1]?.content)).toContain("All models failed (2)");
    });
  });

  it("adopts pending auto-continuation from chat history after a reload", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-tools-load-reload";
    gateway.historyPayload = {
      messages: [],
      status: null,
      activeRunId: null,
      autoContinuationPending: {
        kind: "tools_load",
        scheduledAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      },
    };

    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => {
      expect(result.current.isRunning).toBe(true);
    });

    await act(async () => {
      await result.current.sendMessage("queued during reload gap");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("queued during reload gap") }),
    );

    gateway.historyPayload = { messages: [], status: null, activeRunId: null };
    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "run-continuation",
      });
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "end",
        runId: "run-continuation",
      });
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("queued during reload gap") }),
      );
    });
  });

  it("adopts queued same-session work from chat history after a reload", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-queued-reload";
    gateway.historyPayload = {
      messages: [],
      status: "running",
      activeRunId: null,
      queuedRunPending: true,
    };

    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => {
      expect(result.current.isRunning).toBe(true);
    });

    await act(async () => {
      await result.current.sendMessage("hold until queued run starts");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("hold until queued run starts") }),
    );
  });

  it("adopts tool continuation from sessionActivity after a reload", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-activity-continuation";
    gateway.historyPayload = {
      messages: [],
      status: null,
      activeRunId: null,
      sessionActivity: {
        state: "tool_continuation",
        active: true,
        awaitingUser: false,
        autoContinuationPending: {
          kind: "tools_load",
          scheduledAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
      },
    };

    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => {
      expect(result.current.isRunning).toBe(true);
    });

    await act(async () => {
      await result.current.sendMessage("hold behind activity");
    });

    expect(result.current.queuedCount).toBe(1);
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("hold behind activity") }),
    );
  });

  it("clears a stale spinner when sessionActivity reports waiting for the user", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-activity-waiting";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-waiting",
        stream: "lifecycle",
        data: { phase: "start" },
      });
    });
    expect(result.current.isRunning).toBe(true);

    gateway.historyPayload = {
      messages: [],
      status: "running",
      activeRunId: null,
      sessionActivity: {
        state: "waiting_for_user",
        active: false,
        awaitingUser: true,
        prompt: {
          toolName: "user_prompt",
          toolCallId: "tool-prompt",
          promptId: "prompt-1",
          status: "waiting",
        },
      },
    };

    act(() => {
      gateway.emitStatus("connected");
    });

    await waitFor(() => {
      expect(result.current.isRunning).toBe(false);
    });
  });

  it("uses chat history to recover tools_load continuation state when websocket lifecycle blips", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-tools-load-history";
    const toolsLoadResult = JSON.stringify({
      status: "ok",
      loaded: ["web_search"],
      autoBump: { scheduled: true, remaining: 4 },
    });

    const baseMessages = [
      {
        role: "user",
        content: [{ type: "text", text: "weather in malta" }],
        timestamp: Date.now(),
        __playerOne: { id: "u1", seq: 1 },
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check." },
          {
            type: "toolCall",
            id: "tool-load-1",
            name: "tools_load",
            arguments: { tools: ["web_search"] },
          },
        ],
        timestamp: Date.now(),
        __playerOne: { id: "a1", seq: 2 },
      },
      {
        role: "toolResult",
        toolCallId: "tool-load-1",
        toolName: "tools_load",
        content: [{ type: "text", text: toolsLoadResult }],
        isError: false,
        timestamp: Date.now(),
        __playerOne: { id: "t1", seq: 3 },
      },
    ];

    gateway.historyPayload = {
      messages: baseMessages,
      status: null,
      activeRunId: null,
      autoContinuationPending: null,
    };

    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "tool",
        data: { phase: "start", name: "tools_load", toolCallId: "tool-load-1" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "lifecycle",
        data: { phase: "end" },
      });
    });

    await waitFor(() => {
      expect(result.current.isRunning).toBe(true);
    });

    gateway.historyPayload = {
      messages: [
        ...baseMessages,
        {
          role: "user",
          content: [{ type: "text", text: "[[oc:tools-loaded]] {\"tools\":[\"web_search\"],\"bumpsRemaining\":4}" }],
          timestamp: Date.now(),
          __playerOne: { id: "u2", seq: 4 },
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "It is warm and sunny in Malta." }],
          timestamp: Date.now(),
          __playerOne: { id: "a2", seq: 5 },
        },
      ],
      status: null,
      activeRunId: null,
      autoContinuationPending: null,
    };

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "end",
        runId: "run-continuation",
      });
    });

    await waitFor(() => {
      expect(result.current.isRunning).toBe(false);
      expect(JSON.stringify(result.current.messages)).toContain("warm and sunny");
    });
  });

  it("clears stale running state when refreshed history has the final assistant reply", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-final-history";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-final",
        stream: "lifecycle",
        data: { phase: "start" },
      });
    });
    expect(result.current.isRunning).toBe(true);

    gateway.historyPayload = {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "search cars" }],
          timestamp: Date.now(),
          __playerOne: { id: "u1", seq: 1 },
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Search finished." }],
          timestamp: Date.now(),
          __playerOne: { id: "a1", seq: 2 },
        },
      ],
      status: null,
      activeRunId: null,
    };

    act(() => {
      gateway.emitStatus("connected");
    });

    await waitFor(() => {
      expect(result.current.isRunning).toBe(false);
      expect(JSON.stringify(result.current.messages)).toContain("Search finished");
    });
  });

  it("reconciles transcript append events while a run still appears active", async () => {
    vi.useFakeTimers();
    try {
      const gateway = new MockGatewayClient();
      const sessionKey = "agent:test:aa:session-append-reconcile";
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      act(() => {
        gateway.emit("agent", {
          sessionKey,
          runId: "run-append",
          stream: "lifecycle",
          data: { phase: "start" },
        });
      });
      expect(result.current.isRunning).toBe(true);

      gateway.historyPayload = {
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "search cars" }],
            timestamp: Date.now(),
            __playerOne: { id: "u1", seq: 1 },
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "Search finished after append." }],
            timestamp: Date.now(),
            __playerOne: { id: "a1", seq: 2 },
          },
        ],
        status: null,
        activeRunId: null,
      };
      gateway.orchestrationEvents.push({
        type: "session_index.updated",
        entityId: sessionKey,
        payload: { action: "append_message" },
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(result.current.isRunning).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(700);
      });

      expect(result.current.isRunning).toBe(false);
      expect(JSON.stringify(result.current.messages)).toContain("Search finished after append");
    } finally {
      vi.useRealTimers();
    }
  });

  // Every compaction episode ends with `chat.compaction.end`, however it ends. Only a completed one rewrites the
  // transcript, so only it needs the whole window read again; any other end reads what is new.
  describe("a compaction end", () => {
    const rows = [
      { role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now(), __playerOne: { id: "u1", seq: 1 } },
      {
        role: "assistant",
        content: [{ type: "text", text: "hi there" }],
        timestamp: Date.now(),
        __playerOne: { id: "a1", seq: 2 },
      },
    ];

    async function openChat(sessionKey: string) {
      const gateway = new MockGatewayClient();
      gateway.historyPayload = { messages: rows, status: null, activeRunId: null };
      const view = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), {
        wrapper: createWrapper(gateway),
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(JSON.stringify(view.result.current.messages)).toContain("hi there");
      return { gateway, ...view };
    }

    /** What the chat asked the gateway for from now on, as a full read of its window or a read past the cursor. */
    function watchReads(gateway: MockGatewayClient) {
      const reads: { method: string; after: unknown }[] = [];
      gateway.requestObserver = (method, params) => {
        if (method === "chat.history.page" || method === "chat.history" || method === "sessions.messages.open") {
          reads.push({ method, after: params.after });
        }
      };
      const isDelta = (read: { method: string; after: unknown }) =>
        read.method === "chat.history.page" && read.after !== undefined;
      return { reads, whole: () => reads.filter((read) => !isDelta(read)) };
    }

    const endEvent = (sessionKey: string, over: Record<string, unknown>) => ({
      type: "chat.compaction.end",
      entityId: sessionKey,
      payload: { sessionKey, episodeId: "cmp-1", ...over },
    });

    it("reads the whole window again when the compaction completed", async () => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:compaction-end-completed";
        const { gateway } = await openChat(sessionKey);
        const watched = watchReads(gateway);

        gateway.orchestrationEvents.push(endEvent(sessionKey, { completed: true }));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_200);
        });

        expect(watched.whole().length).toBeGreaterThan(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ["failed", { completed: false, reason: "provider_failed" }],
      ["declined", { completed: false, declined: true, reason: "keep_recent_consumed_history" }],
      ["skipped as needless", { completed: false, declined: true, benign: true, reason: "no_real_history" }],
      ["interrupted", { completed: false, reason: "interrupted" }],
    ])("only reads what is new when the compaction %s", async (_label, over) => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:compaction-end-not-completed";
        const { gateway } = await openChat(sessionKey);
        const watched = watchReads(gateway);

        gateway.orchestrationEvents.push(endEvent(sessionKey, over));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_200);
        });

        expect(watched.reads.length).toBeGreaterThan(0);
        expect(watched.whole()).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the reply that is being written when an end arrives while the turn streams", async () => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:compaction-end-streaming";
        const { gateway, result } = await openChat(sessionKey);

        act(() => {
          gateway.emit("agent", { sessionKey, runId: "run-streaming", stream: "lifecycle", data: { phase: "start" } });
        });
        act(() => {
          gateway.emit("agent", {
            sessionKey,
            runId: "run-streaming",
            stream: "assistant",
            data: { text: "a partial reply", delta: "a partial reply" },
          });
        });
        // The streamed text reaches the thread on the next frame.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200);
        });
        expect(result.current.isRunning).toBe(true);
        expect(JSON.stringify(result.current.messages)).toContain("a partial reply");

        // The event feed is read every 2.5 s, so the end is handled by 2.6 s.
        gateway.orchestrationEvents.push(endEvent(sessionKey, { completed: false, reason: "interrupted" }));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2_600);
        });

        expect(result.current.isRunning).toBe(true);
        expect(JSON.stringify(result.current.messages)).toContain("a partial reply");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // A run that only compacts writes its durable entries after its call (about twenty seconds), so the chat draws the
  // compaction's card from a live record meanwhile (hooks/useLiveCompaction.ts) and shows no working state for it: no
  // running turn, no empty reply, Stop disabled as "Compacting".
  describe("a live compaction", () => {
    const rows = [
      { role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now(), __playerOne: { id: "lc-u1", seq: 1 } },
      { role: "assistant", content: [{ type: "text", text: "hi there" }], timestamp: Date.now(), __playerOne: { id: "lc-a1", seq: 2 } },
    ];

    async function openChat(sessionKey: string, activity?: Record<string, unknown>) {
      const gateway = new MockGatewayClient();
      gateway.historyPayload = { messages: rows, status: null, activeRunId: null, ...(activity ? { sessionActivity: activity } : {}) };
      const original = gateway.request.getMockImplementation()!;
      gateway.request.mockImplementation(async (method, params) => {
        if (method === "chat.send") return { ok: true, payload: { runId: "run-compact" } };
        return original(method, params);
      });
      const view = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), { wrapper: createWrapper(gateway) });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      return { gateway, ...view };
    }

    /** What the thread is told: the orchestration feed is read every 2.5 s. */
    async function announce(
      gateway: MockGatewayClient,
      sessionKey: string,
      type: "chat.compaction.start" | "chat.compaction.end",
      payload: Record<string, unknown>,
    ) {
      gateway.orchestrationEvents.push({ type, entityId: sessionKey, payload: { sessionKey, ...payload } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_600);
      });
    }

    const assistantRows = (messages: Array<{ role: string }>) => messages.filter((message) => message.role === "assistant");

    it("a typed /compact: the card's first stage from the send, then running at the start, then gone at the end", async () => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:live-typed";
        const { gateway, result } = await openChat(sessionKey);
        const before = assistantRows(result.current.messages).length;

        let send: Promise<void> | undefined;
        act(() => {
          send = result.current.sendMessage("/compact");
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(50);
        });

        // Stood down at once; the card waits out its hold.
        expect(result.current.isCompacting).toBe(true);
        expect(result.current.liveCompaction).toBeNull();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });
        expect(result.current.liveCompaction).toEqual({ stage: "requested", requestSource: "user" });

        // The runtime accepts the send at once, and the chat reads as queued and active until it compacts.
        act(() => {
          gateway.emit("sessions.changed", {
            sessionKey,
            phase: "accepted",
            sessionActivity: {
              sessionKey,
              state: "queued",
              active: true,
              compacting: false,
              awaitingUser: false,
              source: "queued",
              updatedAt: Date.now(),
            },
          });
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        expect(result.current.isRunning, "no running turn for a compaction").toBe(false);
        expect(assistantRows(result.current.messages), "no empty reply").toHaveLength(before);

        // The runtime latches it and says so.
        await announce(gateway, sessionKey, "chat.compaction.start", { episodeId: "cmp-typed-1", requestSource: "user" });
        expect(result.current.liveCompaction).toEqual({ operationId: "cmp-typed-1", stage: "running", requestSource: "user" });
        expect(result.current.isCompacting).toBe(true);
        expect(result.current.isRunning).toBe(false);

        // Its end, in any outcome; a skip leaves no entries, so the card goes.
        await announce(gateway, sessionKey, "chat.compaction.end", { episodeId: "cmp-typed-1", completed: false, benign: true });
        expect(result.current.liveCompaction).toBeNull();
        act(() => {
          gateway.emit("chat", { sessionKey, runId: "run-compact", state: "final" });
        });
        await act(async () => {
          await send;
        });
        expect(result.current.isCompacting).toBe(false);
        expect(result.current.isRunning).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a typed /compact that the runtime declines at once leaves no card at all", async () => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:live-instant";
        const { gateway, result } = await openChat(sessionKey);

        let send: Promise<void> | undefined;
        act(() => {
          send = result.current.sendMessage("/compact");
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        // The command comes straight back (nothing to compact): its final, inside the hold.
        act(() => {
          gateway.emit("chat", { sessionKey, runId: "run-compact", state: "final" });
        });
        await act(async () => {
          await send;
          await vi.advanceTimersByTimeAsync(1_000);
        });

        expect(result.current.liveCompaction).toBeNull();
        expect(result.current.isCompacting).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a compaction nobody here asked for (Compact now, idle, the trigger): drawn from the runtime's start, until its end", async () => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:live-announced";
        const { gateway, result } = await openChat(sessionKey);
        expect(result.current.liveCompaction).toBeNull();

        await announce(gateway, sessionKey, "chat.compaction.start", {
          episodeId: "cmp-idle-1",
          requestSource: "auto",
          autoCause: "idle",
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });
        expect(result.current.liveCompaction).toEqual({
          operationId: "cmp-idle-1",
          stage: "running",
          requestSource: "auto",
          autoCause: "idle",
        });
        expect(result.current.isCompacting).toBe(true);
        expect(result.current.isRunning).toBe(false);
        expect(assistantRows(result.current.messages)).toHaveLength(1);

        // A compaction that was made: the chat stops standing down for it at once, and its card waits for its entries.
        await announce(gateway, sessionKey, "chat.compaction.end", { episodeId: "cmp-idle-1", completed: true });
        expect(result.current.isCompacting).toBe(false);
        expect(result.current.liveCompaction).toMatchObject({ operationId: "cmp-idle-1" });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5_200);
        });
        expect(result.current.liveCompaction).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("an end for another episode does not end it, and an end that comes with its start in one batch ends it", async () => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:live-batch";
        const { gateway, result } = await openChat(sessionKey);

        // Start and end in one poll: an instant skip. Nothing is left, and nothing was drawn.
        gateway.orchestrationEvents.push(
          { type: "chat.compaction.start", entityId: sessionKey, payload: { sessionKey, episodeId: "cmp-b-1" } },
          { type: "chat.compaction.end", entityId: sessionKey, payload: { sessionKey, episodeId: "cmp-b-1", completed: false } },
        );
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2_600);
        });
        expect(result.current.liveCompaction).toBeNull();
        expect(result.current.isCompacting).toBe(false);

        await announce(gateway, sessionKey, "chat.compaction.start", { episodeId: "cmp-b-2" });
        await announce(gateway, sessionKey, "chat.compaction.end", { episodeId: "cmp-b-1", completed: true });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });
        expect(result.current.liveCompaction).toMatchObject({ operationId: "cmp-b-2" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("a tab opened in the middle of one: drawn from the chat's activity, with no working state", async () => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:live-reload";
        const { result } = await openChat(sessionKey, {
          sessionKey,
          state: "running",
          active: true,
          compacting: true,
          awaitingUser: false,
          source: "active_run",
          updatedAt: Date.now(),
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });

        expect(result.current.isCompacting).toBe(true);
        expect(result.current.liveCompaction).toEqual({ stage: "running" });
        // The chat is active (the compaction run is a run), and still no reply is made up for it.
        expect(assistantRows(result.current.messages)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("the card hands over to the entries when they land, and is not drawn twice", async () => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:live-handoff";
        const { gateway, result } = await openChat(sessionKey);
        await announce(gateway, sessionKey, "chat.compaction.start", { episodeId: "cmp-h-1", requestSource: "user" });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });
        expect(result.current.liveCompaction).toMatchObject({ operationId: "cmp-h-1" });

        const status = (state: string, seq: number) => ({
          role: "system",
          content: `[system] Conversation compaction ${state}.`,
          timestamp: Date.now(),
          playerOneSystem: {
            type: "compaction",
            severity: "info",
            data: { source: "compaction", event: "status", state, operationId: "cmp-h-1" },
          },
          __playerOne: { id: `cmp-h-${seq}`, seq },
        });
        gateway.historyPayload = {
          messages: [...rows, status("requested", 3), status("running", 4), status("completed", 5)],
          status: null,
          activeRunId: null,
        };
        gateway.orchestrationEvents.push({
          type: "session_index.updated",
          entityId: sessionKey,
          payload: { action: "append_message" },
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_200);
        });

        expect(result.current.liveCompaction).toBeNull();
        expect(result.current.isCompacting).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a compacting frame no longer makes a running reply", async () => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:live-frame";
        const { gateway, result } = await openChat(sessionKey);

        act(() => {
          gateway.emit("agent", { sessionKey, runId: "compact-cmp-f-1", stream: "compaction", data: { phase: "start" } });
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });
        expect(result.current.isCompacting).toBe(true);
        expect(result.current.isRunning).toBe(false);
        expect(result.current.liveCompaction).toEqual({ stage: "running" });
        expect(assistantRows(result.current.messages)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    const queuedPush = (sessionKey: string, activeRunId: string) => ({
      sessionKey,
      phase: "accepted",
      sessionActivity: {
        sessionKey,
        state: "queued",
        active: true,
        compacting: false,
        awaitingUser: false,
        activeRunId,
        source: "queued",
        updatedAt: Date.now(),
      },
    });

    // The empty reply placeholder is no row (a merge skips an empty overlay), so the working state it stands for is read
    // from the lines the sync logs when it makes or drops one.
    const loggedStates = (log: { mock: { calls: unknown[][] } }) =>
      log.mock.calls.filter(([channel]) => channel === "state").map(([, name]) => String(name));

    it("the compaction this tab sent is told by its run: a message sent next gets its working state, the compaction's run does not", async () => {
      vi.useFakeTimers();
      const log = vi.spyOn(chatDebug, "log");
      try {
        const sessionKey = "agent:test:aa:live-run-id";
        const { gateway, result } = await openChat(sessionKey);

        let send: Promise<void> | undefined;
        act(() => {
          send = result.current.sendMessage("/compact");
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(50);
        });

        // The run the send's answer named: no running turn and no empty reply for it.
        act(() => {
          gateway.emit("sessions.changed", queuedPush(sessionKey, "run-compact"));
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        expect(result.current.isRunning).toBe(false);
        expect(loggedStates(log)).not.toContain("session-event-queued");

        // Another run, the reply to the next message: a reply to wait for, with its running turn, as ever.
        act(() => {
          gateway.emit("sessions.changed", queuedPush(sessionKey, "run-real"));
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        expect(result.current.isRunning).toBe(true);
        expect(loggedStates(log)).toContain("session-event-queued");

        act(() => {
          gateway.emit("chat", { sessionKey, runId: "run-compact", state: "final" });
        });
        await act(async () => {
          await send;
        });
      } finally {
        log.mockRestore();
        vi.useRealTimers();
      }
    });

    it("a tab that did not send the /compact drops the empty reply it made for the accepted push when the compaction's record begins", async () => {
      vi.useFakeTimers();
      const log = vi.spyOn(chatDebug, "log");
      try {
        const sessionKey = "agent:test:aa:live-second-tab";
        const { gateway, result } = await openChat(sessionKey);

        // Another tab sent it: this one knows only that the chat is queued and active, and makes a running turn.
        act(() => {
          gateway.emit("sessions.changed", queuedPush(sessionKey, "run-other-tab"));
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        expect(result.current.isRunning).toBe(true);
        expect(loggedStates(log)).toContain("session-event-queued");
        expect(loggedStates(log)).not.toContain("compaction-placeholder-dropped");

        // The runtime announces the compaction: the card says what is happening, and the empty reply goes.
        await announce(gateway, sessionKey, "chat.compaction.start", { episodeId: "cmp-second-1", requestSource: "user" });
        expect(result.current.isCompacting).toBe(true);
        expect(loggedStates(log)).toContain("compaction-placeholder-dropped");
      } finally {
        log.mockRestore();
        vi.useRealTimers();
      }
    });

    const statusRow = (state: string, seq: number, operationId: string) => ({
      role: "system",
      content: `[system] Conversation compaction ${state}.`,
      timestamp: Date.now(),
      playerOneSystem: {
        type: "compaction",
        severity: "info",
        data: { source: "compaction", event: "status", state, operationId },
      },
      __playerOne: { id: `lc-${operationId}-${seq}`, seq },
    });

    async function syncRows(gateway: MockGatewayClient, sessionKey: string, extra: unknown[]) {
      gateway.historyPayload = { messages: [...rows, ...extra], status: null, activeRunId: null };
      gateway.orchestrationEvents.push({
        type: "session_index.updated",
        entityId: sessionKey,
        payload: { action: "append_message" },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_200);
      });
    }

    it("a tab opened in the middle of one that the runtime names: the record carries the episode, so its entries hand over to it", async () => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:live-reload-named";
        const { gateway, result } = await openChat(sessionKey, {
          sessionKey,
          state: "idle",
          active: false,
          compacting: true,
          compactionEpisodeId: "cmp-rn-1",
          awaitingUser: false,
          source: "idle",
          updatedAt: Date.now(),
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });
        expect(result.current.isCompacting).toBe(true);
        expect(result.current.liveCompaction).toEqual({ operationId: "cmp-rn-1", stage: "running" });

        // Its entries land under that id: the card is theirs from then on, with no second one.
        await syncRows(gateway, sessionKey, [
          statusRow("requested", 3, "cmp-rn-1"),
          statusRow("running", 4, "cmp-rn-1"),
          statusRow("completed", 5, "cmp-rn-1"),
        ]);
        expect(result.current.liveCompaction).toBeNull();
        expect(result.current.isCompacting).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a tab opened during a compaction that no turn is in lets go of Stop when the chat stops saying it compacts", async () => {
      // Compact now, idle and end-of-turn compactions run with the chat inactive: no run ever ends in this tab, so the
      // flag the activity set used to stay set. It is the record's now, and the record reads the activity back.
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:live-sticky";
        const { gateway, result } = await openChat(sessionKey, {
          sessionKey,
          state: "idle",
          active: false,
          compacting: true,
          awaitingUser: false,
          source: "idle",
          updatedAt: Date.now(),
        });
        expect(result.current.isCompacting).toBe(true);

        gateway.historyPayload = {
          messages: rows,
          status: null,
          activeRunId: null,
          sessionActivity: {
            sessionKey,
            state: "idle",
            active: false,
            compacting: false,
            awaitingUser: false,
            source: "idle",
            updatedAt: Date.now(),
          },
        };
        await act(async () => {
          await vi.advanceTimersByTimeAsync(25_000);
        });

        expect(result.current.isCompacting).toBe(false);
        expect(result.current.liveCompaction).toBeNull();
        expect(result.current.isRunning).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a compaction announced under one id and written under another is one card, handed over when its entries end", async () => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:live-ids-differ";
        const { gateway, result } = await openChat(sessionKey);
        await announce(gateway, sessionKey, "chat.compaction.start", { episodeId: "run-d:cache-call" });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });
        expect(result.current.liveCompaction).toMatchObject({ operationId: "run-d:cache-call" });

        // Open entries under the entries' own id: the record stays until they end; the converter draws only the entries.
        await syncRows(gateway, sessionKey, [
          statusRow("requested", 3, "run-d:local-1"),
          statusRow("running", 4, "run-d:local-1"),
        ]);
        expect(result.current.isCompacting).toBe(true);

        await syncRows(gateway, sessionKey, [
          statusRow("requested", 3, "run-d:local-1"),
          statusRow("running", 4, "run-d:local-1"),
          statusRow("completed", 5, "run-d:local-1"),
        ]);
        expect(result.current.liveCompaction).toBeNull();
        expect(result.current.isCompacting).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a compacting frame that carries the episode names the record at once, so the polled start does not rename it", async () => {
      // The frame is a push and the announced start is polled, up to 2.5 s behind: a frame that names no episode makes an
      // unnamed record the card is drawn from, and the start names it later, which remounts the card once.
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:live-frame-id";
        const { gateway, result } = await openChat(sessionKey);

        act(() => {
          gateway.emit("agent", {
            sessionKey,
            runId: "compact-cmp-fi-1",
            stream: "compaction",
            data: { phase: "start", episodeId: "cmp-fi-1" },
          });
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });
        expect(result.current.liveCompaction).toEqual({ operationId: "cmp-fi-1", stage: "running" });

        // The polled start for the same episode names nothing new and keeps who asked.
        await announce(gateway, sessionKey, "chat.compaction.start", { episodeId: "cmp-fi-1", requestSource: "user" });
        expect(result.current.liveCompaction).toEqual({ operationId: "cmp-fi-1", stage: "running", requestSource: "user" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("a compacting frame that names no episode is named by the polled start", async () => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:live-frame-bare";
        const { gateway, result } = await openChat(sessionKey);
        act(() => {
          gateway.emit("agent", { sessionKey, runId: "compact-cmp-fb-1", stream: "compaction", data: { phase: "start" } });
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });
        expect(result.current.liveCompaction).toEqual({ stage: "running" });
        await announce(gateway, sessionKey, "chat.compaction.start", { episodeId: "cmp-fb-1" });
        expect(result.current.liveCompaction).toEqual({ operationId: "cmp-fb-1", stage: "running" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("a skipped entry that the compactor goes on from under the same id does not end the record, and its completion does", async () => {
      vi.useFakeTimers();
      try {
        const sessionKey = "agent:test:aa:live-skip-then-run";
        const { gateway, result } = await openChat(sessionKey);
        await announce(gateway, sessionKey, "chat.compaction.start", { episodeId: "cmp-sk-1" });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });

        await syncRows(gateway, sessionKey, [
          statusRow("requested", 3, "cmp-sk-1"),
          statusRow("skipped", 4, "cmp-sk-1"),
          statusRow("running", 5, "cmp-sk-1"),
        ]);
        expect(result.current.isCompacting, "Compacting stays up while the compactor goes on").toBe(true);
        expect(result.current.liveCompaction).toMatchObject({ operationId: "cmp-sk-1" });

        await syncRows(gateway, sessionKey, [
          statusRow("requested", 3, "cmp-sk-1"),
          statusRow("skipped", 4, "cmp-sk-1"),
          statusRow("running", 5, "cmp-sk-1"),
          statusRow("completed", 6, "cmp-sk-1"),
        ]);
        expect(result.current.liveCompaction).toBeNull();
        expect(result.current.isCompacting).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a chat switch starts again", async () => {
      vi.useFakeTimers();
      try {
        const first = "agent:test:aa:live-switch-1";
        const gateway = new MockGatewayClient();
        gateway.historyPayload = { messages: rows, status: null, activeRunId: null };
        const view = renderHook(({ key }) => useChatSync(key, { agentId: "test" }), {
          wrapper: createWrapper(gateway),
          initialProps: { key: first },
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        await announce(gateway, first, "chat.compaction.start", { episodeId: "cmp-s-1" });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(450);
        });
        expect(view.result.current.liveCompaction).not.toBeNull();

        view.rerender({ key: "agent:test:aa:live-switch-2" });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });

        expect(view.result.current.liveCompaction).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("seeds a revisited session from the transcript cache, then reconciles from the open", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    const sessionKey = "agent:test:aa:transcript-seed-revisit";
    gateway.historyPayload = {
      messages: historyRows("cached", 3),
      status: null,
      activeRunId: null,
    };
    const wrapper = createWrapper(gateway);

    // First visit: authoritative open completes, unmount stores the tail.
    const first = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), { wrapper });
    expect(first.result.current.seededFromRevisitCache).toBe(false);
    await waitFor(() => expect(first.result.current.initialHistoryReady).toBe(true));
    expect(first.result.current.messages).toHaveLength(3);
    first.unmount();

    // Revisit: the transcript grew server-side, and the open is gated so the
    // seed is observable before any response arrives.
    gateway.historyPayload = {
      messages: historyRows("cached", 4),
      status: null,
      activeRunId: null,
    };
    const openGate = deferred();
    gateway.messagesOpenGate = openGate.promise;
    const second = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), { wrapper });

    // Cached tail paints synchronously: no skeleton, three rows, not ready yet.
    // The revisit provenance drives Thread's instant reveal.
    expect(second.result.current.isLoadingHistory).toBe(false);
    expect(second.result.current.messages).toHaveLength(3);
    expect(second.result.current.initialHistoryReady).toBe(false);
    expect(second.result.current.seededFromRevisitCache).toBe(true);

    await act(async () => {
      openGate.resolve();
      await openGate.promise;
    });
    // The authoritative page replaces the seed.
    await waitFor(() => expect(second.result.current.initialHistoryReady).toBe(true));
    expect(second.result.current.messages).toHaveLength(4);
    second.unmount();
  });

  it("stores a pushed-rows tail even when the just-started chat's open never settled", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    const sessionKey = "agent:test:aa:transcript-seed-pushed-tail";
    // Just-started shape: nothing durable at open time, and the open itself
    // hangs (live: it can fail outright mid-first-run) so ready never flips.
    gateway.historyPayload = { messages: [], status: null, activeRunId: null };
    gateway.messagesOpenGate = deferred().promise;
    const wrapper = createWrapper(gateway);

    const first = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), { wrapper });
    // Both turns arrive as live pushes, never through a history fetch.
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageSeq: 1,
        message: {
          role: "user",
          content: "started-chat question",
          __playerOne: { id: "pushed-1", seq: 1 },
        },
      });
      gateway.emit("session.message", {
        sessionKey,
        messageSeq: 2,
        message: {
          role: "assistant",
          content: "started-chat reply",
          __playerOne: { id: "pushed-2", seq: 2 },
        },
      });
    });
    await waitFor(() => expect(first.result.current.messages.length).toBeGreaterThanOrEqual(2));
    expect(first.result.current.initialHistoryReady).toBe(false);
    first.unmount();

    // Revisit with the open gated: only a stored pushed-rows tail can paint.
    const second = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), { wrapper });
    expect(second.result.current.seededFromRevisitCache).toBe(true);
    expect(second.result.current.isLoadingHistory).toBe(false);
    expect(JSON.stringify(second.result.current.messages)).toContain("started-chat reply");
    second.unmount();
  });

  it("seeds a revisit of a chat that started in place (null -> real key)", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    const sessionKey = "agent:test:aa:transcript-seed-inplace-start";
    gateway.historyPayload = { messages: [], status: null, activeRunId: null };
    const wrapper = createWrapper(gateway);

    // The live started-chat shape: the hook mounts for a NEW chat with no
    // session key, then the key arrives in place when the URL flips under the
    // frozen runtime key -- no remount.
    const first = renderHook(
      ({ key }: { key: string | null }) => useChatSync(key, { agentId: "test" }),
      { wrapper, initialProps: { key: null as string | null } },
    );
    first.rerender({ key: sessionKey });
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageSeq: 1,
        message: {
          role: "user",
          content: "inplace-start question",
          __playerOne: { id: "inplace-1", seq: 1 },
        },
      });
      gateway.emit("session.message", {
        sessionKey,
        messageSeq: 2,
        message: {
          role: "assistant",
          content: "inplace-start reply",
          __playerOne: { id: "inplace-2", seq: 2 },
        },
      });
    });
    await waitFor(() => expect(first.result.current.messages.length).toBeGreaterThanOrEqual(2));
    first.unmount();

    // Revisit with the open gated: only the close-time store can paint.
    gateway.messagesOpenGate = deferred().promise;
    const second = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), { wrapper });
    expect(second.result.current.seededFromRevisitCache).toBe(true);
    expect(second.result.current.isLoadingHistory).toBe(false);
    expect(JSON.stringify(second.result.current.messages)).toContain("inplace-start reply");
    second.unmount();
  });

  it("marks initialMessages seeds as not revisit-cache (no instant reveal)", () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    gateway.messagesOpenGate = deferred().promise;
    const { result, unmount } = renderHook(
      () => useChatSync("agent:test:aa:transcript-seed-initial-messages", {
        agentId: "test",
        initialMessages: historyRows("session-context", 2) as never,
      }),
      { wrapper: createWrapper(gateway) },
    );
    // Painted (no skeleton) but lossy: the settle heuristic must stay on.
    expect(result.current.isLoadingHistory).toBe(false);
    expect(result.current.messages).toHaveLength(2);
    expect(result.current.seededFromRevisitCache).toBe(false);
    unmount();
  });

  it("does not re-store a seed-only visit whose authoritative open never settled", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    const sessionKey = "agent:test:aa:transcript-seed-flick";
    gateway.historyPayload = {
      messages: historyRows("cached", 2),
      status: null,
      activeRunId: null,
    };
    const wrapper = createWrapper(gateway);

    const first = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), { wrapper });
    await waitFor(() => expect(first.result.current.initialHistoryReady).toBe(true));
    first.unmount();

    // Flick through: seeded from cache, unmounted before the gated open lands.
    const flickGate = deferred();
    gateway.messagesOpenGate = flickGate.promise;
    const flick = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), { wrapper });
    expect(flick.result.current.messages).toHaveLength(2);
    expect(flick.result.current.initialHistoryReady).toBe(false);
    flick.unmount();
    await act(async () => {
      flickGate.resolve();
      await flickGate.promise;
    });

    // The flick must not have refreshed the entry's clock: expire the original
    // store's timestamp and the revisit misses (fresh skeleton, no stale rows).
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 120_001);
      gateway.messagesOpenGate = deferred().promise;
      const third = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), { wrapper });
      expect(third.result.current.messages).toHaveLength(0);
      expect(third.result.current.isLoadingHistory).toBe(true);
      third.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("claims a click-time atomic open without losing an in-flight push", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    gateway.historyPayload = {
      messages: [{
        role: "assistant",
        content: "History captured at the open boundary.",
        __playerOne: { id: "atomic-history-1", seq: 1 },
      }],
      status: null,
      activeRunId: null,
    };
    const openGate = deferred();
    gateway.messagesOpenGate = openGate.promise;
    const sessionKey = "agent:test:aa:atomic-history-open";
    gateway.messagesOpenBeforeResponse = () => {
      gateway.emit("session.message", {
        sessionKey,
        messageSeq: 1,
        message: {
          role: "assistant",
          content: "History captured at the open boundary.",
          __playerOne: { id: "atomic-history-1", seq: 1 },
        },
      });
      gateway.emit("session.message", {
        sessionKey,
        messageSeq: 2,
        message: {
          role: "assistant",
          content: "Pushed after the snapshot but before its response.",
          __playerOne: { id: "atomic-push-2", seq: 2 },
        },
      });
    };
    beginEarlyChatOpen(gateway as never, sessionKey);
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => {
      expect(
        gateway.request.mock.calls.filter(([method]) => method === "sessions.messages.open"),
      ).toHaveLength(1);
    });
    await act(async () => {
      openGate.resolve();
      await openGate.promise;
    });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const rendered = JSON.stringify(result.current.messages);
    expect(rendered).toContain("History captured at the open boundary.");
    expect(rendered).toContain("Pushed after the snapshot but before its response.");
    expect(result.current.messages.filter((message) =>
      message.messageId === "atomic-history-1"
    )).toHaveLength(1);
    expect(result.current.messages.filter((message) =>
      message.messageId === "atomic-push-2"
    )).toHaveLength(1);
    expect(
      gateway.request.mock.calls.filter(([method]) => method === "chat.history.page"),
    ).toHaveLength(0);
    expect(
      gateway.request.mock.calls.filter(([method]) => method === "chat.activity"),
    ).toHaveLength(0);
    expect(
      gateway.request.mock.calls.filter(([method]) => method === "sessions.messages.subscribe"),
    ).toHaveLength(0);
  });

  it("falls back to the existing subscribe, history and cursor sequence when atomic open fails", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    gateway.messagesOpenFails = true;
    const sessionKey = "agent:test:aa:atomic-history-fallback";
    beginEarlyChatOpen(gateway as never, sessionKey);
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    expect(
      gateway.request.mock.calls.filter(([method]) => method === "sessions.messages.open"),
    ).toHaveLength(1);
    expect(
      gateway.request.mock.calls.filter(([method]) => method === "sessions.messages.subscribe"),
    ).toHaveLength(1);
    expect(
      gateway.request.mock.calls.filter(([method]) => method === "chat.history.page"),
    ).toHaveLength(2);
    expect(
      gateway.request.mock.calls.filter(([method]) => method === "chat.activity"),
    ).toHaveLength(1);
  });

  it("starts empty on a sessionPending open and retires a flushed row on its durable push", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    gateway.messagesOpenSessionPending = true;
    const sessionKey = "agent:test:aa:pending-open-first-send";
    seedPausedQueue(sessionKey, [{ id: "jammed-row", text: "first send creates the session" }]);
    beginEarlyChatOpen(gateway as never, sessionKey);
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    // The pending answer is a valid empty snapshot, not a failure: no fallback
    // to the paged or legacy history sequence.
    expect(result.current.messages).toHaveLength(0);
    expect(
      gateway.request.mock.calls.filter(([method]) => method === "chat.history.page"),
    ).toHaveLength(0);
    expect(
      gateway.request.mock.calls.filter(([method]) => method === "sessions.messages.subscribe"),
    ).toHaveLength(0);
    await waitFor(() => expect(result.current.queuedCount).toBe(1));

    // Flush the row that sat queued while the session did not exist -- this
    // send is what creates the session (the recorded incident shape).
    await act(async () => {
      await result.current.sendNowFromQueue("jammed-row");
    });
    expect(result.current.queuedCount).toBe(1);
    expect(result.current.queuedMessages[0]?.status).toBe("delivering");

    // The durable echo arrives on the subscription the pending open retained.
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-first-send",
        messageSeq: 1,
        message: {
          role: "user",
          content: "first send creates the session",
          timestamp: Date.now(),
          __playerOne: {
            id: "durable-first-send",
            seq: 1,
            clientMessageId: "jammed-row",
          },
        },
      });
    });

    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(JSON.stringify(result.current.messages)).toContain("first send creates the session");
  });

  it("seeds the missing cursor from a run lifecycle event and retires the row it fetches", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    gateway.messagesOpenSessionPending = true;
    const sessionKey = "agent:test:aa:pending-open-missed-push";
    seedPausedQueue(sessionKey, [{ id: "missed-push-row", text: "echo push was lost" }]);
    beginEarlyChatOpen(gateway as never, sessionKey);
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    await waitFor(() => expect(result.current.queuedCount).toBe(1));
    await act(async () => {
      await result.current.sendNowFromQueue("missed-push-row");
    });
    expect(result.current.queuedMessages[0]?.status).toBe("delivering");
    const pagesBefore = gateway.request.mock.calls
      .filter(([method]) => method === "chat.history.page").length;

    // No push arrives (the wedge case). The durable row exists server-side;
    // a run lifecycle event on the cursor-less chat must trigger the fetch
    // that observes it, or the row can never retire.
    gateway.historyPayload = {
      messages: [{
        role: "user",
        content: "echo push was lost",
        __playerOne: {
          id: "durable-missed-push",
          seq: 1,
          clientMessageId: "missed-push-row",
        },
      }],
    };
    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "end",
        runId: "missed-push-row",
        status: "done",
      });
    });

    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(
      gateway.request.mock.calls.filter(([method]) => method === "chat.history.page").length,
    ).toBeGreaterThan(pagesBefore);
    expect(JSON.stringify(result.current.messages)).toContain("echo push was lost");
  });

  it("does not replay chat history in the former five-second idle window", async () => {
    vi.useFakeTimers();
    try {
      const gateway = new MockGatewayClient();
      const sessionKey = "agent:test:aa:quiet-cursor-heartbeat";
      renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      const initialPages = gateway.request.mock.calls
        .filter(([method]) => method === "chat.history.page");
      expect(
        gateway.request.mock.calls.filter(([method]) => method === "sessions.messages.open"),
      ).toHaveLength(0);
      // One bounded initial page plus one metadata-sized delta that closes the
      // targeted-subscription setup gap.
      expect(initialPages).toHaveLength(2);
      expect(initialPages[0]?.[1]).not.toHaveProperty("after");
      expect(initialPages[1]?.[1]).toEqual(expect.objectContaining({ after: 0 }));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(
        gateway.request.mock.calls.filter(([method]) => method === "chat.history.page"),
      ).toHaveLength(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(51_000);
      });
      const pagesAfterHeartbeat = gateway.request.mock.calls
        .filter(([method]) => method === "chat.history.page");
      expect(pagesAfterHeartbeat).toHaveLength(3);
      expect(pagesAfterHeartbeat[2]?.[1]).toEqual(expect.objectContaining({ after: 0 }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps quiet heartbeats off legacy history when the advertised pager fails", async () => {
    vi.useFakeTimers();
    try {
      const gateway = new MockGatewayClient();
      gateway.features = { methods: ["chat.history.page"], events: [] };
      gateway.historyPayload = {
        messages: [{
          role: "assistant",
          content: "Keep this bounded history window.",
          __playerOne: { id: "bounded-history-window", seq: 1 },
        }],
        status: null,
        activeRunId: null,
      };
      const sessionKey = "agent:test:aa:quiet-advertised-pager-failure";
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      const initialPageCount = gateway.request.mock.calls
        .filter(([method]) => method === "chat.history.page").length;
      expect(initialPageCount).toBe(2);

      gateway.historyPageSupported = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      });

      expect(
        gateway.request.mock.calls.filter(([method]) => method === "chat.history.page"),
      ).toHaveLength(initialPageCount + 5);
      expect(
        gateway.request.mock.calls.filter(([method]) => method === "chat.history"),
      ).toHaveLength(0);
      expect(JSON.stringify(result.current.messages)).toContain("Keep this bounded history window.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains legacy history compatibility when the runtime does not advertise the pager", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: [], events: [] };
    gateway.historyPageSupported = false;
    gateway.historyPayload = {
      messages: [{
        role: "assistant",
        content: "Recovered through the old-gateway history fallback.",
        __playerOne: { id: "legacy-history-fallback", seq: 1 },
      }],
      status: null,
      activeRunId: null,
    };
    const sessionKey = "agent:test:aa:legacy-history-compatibility";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    expect(
      gateway.request.mock.calls.filter(([method]) => method === "chat.history").length,
    ).toBeGreaterThan(0);
    expect(JSON.stringify(result.current.messages)).toContain(
      "Recovered through the old-gateway history fallback.",
    );
  });

  it("never aborts a quiet run from the reconciliation timer", async () => {
    vi.useFakeTimers();
    try {
      const gateway = new MockGatewayClient();
      gateway.activitySupported = false;
      const sessionKey = "agent:test:aa:quiet-unconfirmed-run";
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      act(() => {
        gateway.emit("sessions.changed", {
          sessionKey,
          phase: "start",
          runId: "run-quiet-unconfirmed",
        });
      });
      expect(result.current.isRunning).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(11 * 60_000);
      });

      expect(gateway.request).not.toHaveBeenCalledWith("chat.abort", expect.anything());
      expect(
        gateway.request.mock.calls.filter(([method]) => method === "chat.activity").length,
      ).toBeGreaterThan(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not turn a failed activity probe into a 15-second history loop", async () => {
    vi.useFakeTimers();
    try {
      const gateway = new MockGatewayClient();
      gateway.activitySupported = false;
      const sessionKey = "agent:test:aa:activity-unavailable";
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      act(() => {
        gateway.emit("sessions.changed", {
          sessionKey,
          phase: "start",
          runId: "run-without-activity-rpc",
        });
      });
      expect(result.current.isRunning).toBe(true);
      const pageCountBefore = gateway.request.mock.calls
        .filter(([method]) => method === "chat.history.page").length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50_000);
      });

      expect(
        gateway.request.mock.calls.filter(([method]) => method === "chat.history.page"),
      ).toHaveLength(pageCountBefore);
      expect(
        gateway.request.mock.calls.filter(([method]) => method === "chat.activity").length,
      ).toBeGreaterThan(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats ordinary message index events as push-only signals", async () => {
    vi.useFakeTimers();
    try {
      const gateway = new MockGatewayClient();
      const sessionKey = "agent:test:aa:message-push-only";
      const { result } = renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      const pageCountBefore = gateway.request.mock.calls
        .filter(([method]) => method === "chat.history.page").length;

      gateway.orchestrationEvents.push({
        type: "session_index.updated",
        entityId: sessionKey,
        payload: { action: "message" },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(
        gateway.request.mock.calls.filter(([method]) => method === "chat.history.page"),
      ).toHaveLength(pageCountBefore);

      act(() => {
        gateway.emit("session.message", {
          sessionKey,
          messageSeq: 1,
          message: {
            role: "assistant",
            content: "Persisted once, pushed once.",
            __playerOne: { id: "push-only-1", seq: 1 },
          },
        });
      });
      expect(JSON.stringify(result.current.messages)).toContain("Persisted once, pushed once");
      expect(
        gateway.request.mock.calls.filter(([method]) => method === "chat.history.page"),
      ).toHaveLength(pageCountBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a bounded message delta when an older runtime has no targeted push", async () => {
    vi.useFakeTimers();
    try {
      const gateway = new MockGatewayClient();
      gateway.targetedMessageSubscriptionsSupported = false;
      const sessionKey = "agent:test:aa:legacy-message-delta";
      renderHook(
        () => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway) },
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      const pageCountBefore = gateway.request.mock.calls
        .filter(([method]) => method === "chat.history.page").length;
      gateway.historyPayload = {
        messages: [{
          role: "assistant",
          content: "Recovered through the cursor fallback.",
          __playerOne: { id: "legacy-delta-1", seq: 1 },
        }],
        status: null,
        activeRunId: null,
      };
      gateway.orchestrationEvents.push({
        type: "session_index.updated",
        entityId: sessionKey,
        payload: { action: "message" },
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_900);
      });
      const pageCalls = gateway.request.mock.calls
        .filter(([method]) => method === "chat.history.page");
      expect(pageCalls).toHaveLength(pageCountBefore + 1);
      expect(pageCalls.at(-1)?.[1]).toEqual(expect.objectContaining({ after: 0 }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets instead of merging a rewrite plus growth from a lineage-less pager", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:legacy-rewrite-growth";
    gateway.historyPayload = {
      messages: [{
        role: "assistant",
        content: "Original first row.",
        __playerOne: { id: "legacy-row-1", seq: 1 },
      }],
      status: null,
      activeRunId: null,
      lineage: null,
      rev: "legacy-revision-1",
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    gateway.historyPayload = {
      messages: [
        {
          role: "assistant",
          content: "Rewritten first row.",
          __playerOne: { id: "legacy-row-1", seq: 1 },
        },
        {
          role: "assistant",
          content: "New second row.",
          __playerOne: { id: "legacy-row-2", seq: 2 },
        },
      ],
      status: null,
      activeRunId: null,
      lineage: null,
      rev: "legacy-revision-2",
    };
    act(() => gateway.emitStatus("connected"));

    await waitFor(() => {
      const rendered = JSON.stringify(result.current.messages);
      expect(rendered).toContain("Rewritten first row.");
      expect(rendered).not.toContain("Original first row.");
      expect(rendered).toContain("New second row.");
    });
    const reconnectPages = gateway.request.mock.calls
      .filter(([method]) => method === "chat.history.page")
      .slice(2);
    expect(reconnectPages.some(([, params]) => !("after" in params))).toBe(true);
  });

  it("keeps a seeded session outside the authoritative history baseline until opening sync completes", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:seeded-history-baseline";
    const initialGate = deferred();
    gateway.historyPageGate = initialGate.promise;
    gateway.historyPayload = {
      messages: [{ role: "assistant", content: "Authoritative history." }],
      status: null,
      activeRunId: null,
    };

    const { result } = renderHook(
      () => useChatSync(sessionKey, {
        agentId: "test",
        initialMessages: [{ role: "assistant", content: "Seeded history." }],
      }),
      { wrapper: createWrapper(gateway) },
    );

    expect(result.current.isLoadingHistory).toBe(false);
    expect(result.current.initialHistoryReady).toBe(false);
    await waitFor(() => expect(gateway.historyPageRequestsInFlight).toBe(1));

    await act(async () => {
      initialGate.resolve();
    });
    gateway.historyPageGate = null;

    await waitFor(() => expect(result.current.initialHistoryReady).toBe(true));
  });

  it("loads prior history when the first snapshot races a run starting in another browser", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:open-mid-run";
    const initialGate = deferred();
    gateway.historyPageGate = initialGate.promise;
    gateway.historyPayload = {
      messages: [{
        role: "assistant",
        content: "History that existed before this browser joined.",
        __playerOne: { id: "prior-history", seq: 1 },
      }],
      status: "running",
      activeRunId: "run-started-elsewhere",
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(gateway.historyPageRequestsInFlight).toBe(1));

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "run-started-elsewhere",
      });
    });
    expect(result.current.isRunning).toBe(true);
    await act(async () => {
      initialGate.resolve();
    });
    gateway.historyPageGate = null;

    await waitFor(() => {
      expect(result.current.isLoadingHistory).toBe(false);
      expect(JSON.stringify(result.current.messages)).toContain(
        "History that existed before this browser joined.",
      );
    });
    expect(
      gateway.request.mock.calls.filter(([method]) => method === "chat.history.page").length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("serialises reconnect bursts and performs one bounded rewrite reset", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:serialised-reconnect";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const initialPageCount = gateway.request.mock.calls
      .filter(([method]) => method === "chat.history.page").length;

    let releaseHistory: (() => void) | undefined;
    gateway.historyPageGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    act(() => {
      gateway.emitStatus("connected");
      gateway.emitStatus("connected");
      gateway.emitStatus("connected");
    });
    await waitFor(() => expect(gateway.historyPageRequestsInFlight).toBe(1));
    expect(gateway.maxHistoryPageRequestsInFlight).toBe(1);

    gateway.historyPayload = {
      messages: [{
        role: "assistant",
        content: "Authoritative rewritten row.",
        __playerOne: { id: "rewritten-1", seq: 1 },
      }],
      status: null,
      activeRunId: null,
      lineage: "lineage-after-rewrite",
    };
    await act(async () => {
      releaseHistory?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    gateway.historyPageGate = null;

    await waitFor(() => {
      expect(JSON.stringify(result.current.messages)).toContain("Authoritative rewritten row");
    });
    const pageCalls = gateway.request.mock.calls
      .filter(([method]) => method === "chat.history.page");
    expect(gateway.maxHistoryPageRequestsInFlight).toBe(1);
    // One delta from the reconnect burst, one coalesced follow-up, then one
    // recent-window reset after the server proves the lineage changed.
    expect(pageCalls.length - initialPageCount).toBeLessThanOrEqual(3);
    expect(pageCalls.slice(initialPageCount).filter(([, params]) =>
      !("after" in (params as Record<string, unknown>)),
    )).toHaveLength(1);
  });

  it("deduplicates one centred entry fetch without moving the older-page cursor", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:entry-window";
    gateway.historyPayload = {
      messages: historyRows("tail", 300),
      status: null,
      activeRunId: null,
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const authoritativeFloor = Math.min(...result.current.messages.flatMap(
      (message) => message.transcriptSeqs ?? [],
    ));
    expect(authoritativeFloor).toBeGreaterThan(20);

    const aroundGate = deferred();
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "chat.history.page" && params.aroundEntryId === "target-entry") {
        await aroundGate.promise;
        return {
          ok: true,
          payload: {
            sessionId: `session:${sessionKey}`,
            resolvedEntryId: "target-entry",
            messages: [{
              role: "user",
              content: "Old exact target.",
              __playerOne: {
                id: "target-entry",
                seq: 20,
                ts: 1_759_320_123_456,
                turnNo: 8,
              },
            }],
            hasMore: true,
            oldestSeq: 20,
            latestSeq: 300,
            totalCount: 300,
            lineage: `lineage:session:${sessionKey}`,
            throughSeq: 20,
            rev: JSON.stringify(gateway.historyPayload.messages),
            resetRequired: false,
          },
        };
      }
      return await originalRequest(method, params);
    });

    let first!: ReturnType<typeof result.current.loadEntryWindow>;
    let duplicate!: ReturnType<typeof result.current.loadEntryWindow>;
    act(() => {
      first = result.current.loadEntryWindow({
        entryId: "target-entry",
        entryTs: 1_759_320_123_456,
      });
      duplicate = result.current.loadEntryWindow({
        entryId: "target-entry",
        entryTs: 1_759_320_123_456,
      });
    });
    expect(duplicate).toBe(first);
    await waitFor(() => {
      expect(gateway.request.mock.calls.filter(([method, params]) =>
        method === "chat.history.page" &&
        (params as Record<string, unknown>).aroundEntryId === "target-entry",
      )).toHaveLength(1);
    });

    let resolution: Awaited<typeof first> | undefined;
    await act(async () => {
      aroundGate.resolve();
      resolution = await first;
      await duplicate;
    });
    expect(resolution).toEqual({
      state: "found",
      resolvedTarget: {
        entryId: "target-entry",
        entryTs: 1_759_320_123_456,
      },
    });
    await waitFor(() => {
      expect(result.current.messages.some((message) =>
        message.entryLocators?.some((locator) => locator.entryId === "target-entry"),
      )).toBe(true);
      expect(result.current.messages.at(-1)?.messageId).toBe("tail-300");
    });

    await act(async () => {
      await result.current.loadOlder();
    });
    expect(gateway.request.mock.calls.filter(([method, params]) =>
      method === "chat.history.page" &&
      (params as Record<string, unknown>).before === authoritativeFloor,
    )).toHaveLength(1);
  });

  it("focuses the current entry id returned after alias resolution", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:alias-entry-window";
    const entryTs = 1_759_320_654_321;
    gateway.historyPayload = {
      messages: historyRows("tail", 300),
      status: null,
      activeRunId: null,
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "chat.history.page" && params.aroundEntryId === "old-entry") {
        return {
          ok: true,
          payload: {
            sessionId: `session:${sessionKey}`,
            resolvedEntryId: "current-entry",
            messages: [{
              role: "user",
              content: "Alias-resolved target.",
              __playerOne: {
                id: "current-entry",
                seq: 12,
                ts: entryTs,
                turnNo: 4,
              },
            }],
            hasMore: true,
            oldestSeq: 12,
            latestSeq: 300,
            totalCount: 300,
            lineage: `lineage:session:${sessionKey}`,
            throughSeq: 12,
            rev: JSON.stringify(gateway.historyPayload.messages),
            resetRequired: false,
          },
        };
      }
      return await originalRequest(method, params);
    });

    let resolution: Awaited<ReturnType<typeof result.current.loadEntryWindow>> | undefined;
    await act(async () => {
      resolution = await result.current.loadEntryWindow({
        entryId: "old-entry",
        entryTs,
      });
    });

    expect(resolution).toEqual({
      state: "found",
      resolvedTarget: { entryId: "current-entry", entryTs },
    });
    await waitFor(() => expect(result.current.messages.some((message) =>
      message.entryLocators?.some((locator) => locator.entryId === "current-entry"),
    )).toBe(true));
    expect(result.current.messages.some((message) =>
      message.entryLocators?.some((locator) => locator.entryId === "old-entry"),
    )).toBe(false);

    act(() => result.current.clearEntryWindow());
    expect(result.current.messages.some((message) =>
      message.entryLocators?.some((locator) => locator.entryId === "current-entry"),
    )).toBe(false);
    await act(async () => {
      await result.current.loadEntryWindow({ entryId: "old-entry", entryTs });
    });
    expect(gateway.request.mock.calls.filter(([method, params]) =>
      method === "chat.history.page" && params.aroundEntryId === "old-entry",
    )).toHaveLength(2);
  });

  it("keeps the newest entry window when requests finish in reverse order", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:entry-window-race";
    gateway.historyPayload = {
      messages: historyRows("tail", 300),
      status: null,
      activeRunId: null,
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const gates = {
      "entry-a": deferred(),
      "entry-b": deferred(),
    };
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      const entryId = typeof params.aroundEntryId === "string"
        ? params.aroundEntryId
        : undefined;
      if (method === "chat.history.page" && (entryId === "entry-a" || entryId === "entry-b")) {
        await gates[entryId].promise;
        const seq = entryId === "entry-a" ? 10 : 20;
        return {
          ok: true,
          payload: {
            sessionId: `session:${sessionKey}`,
            resolvedEntryId: entryId,
            messages: [{
              role: "user",
              content: `Target ${entryId}.`,
              __playerOne: { id: entryId, seq, ts: seq * 1_000 },
            }],
            hasMore: true,
            oldestSeq: seq,
            latestSeq: 300,
            totalCount: 300,
            lineage: `lineage:session:${sessionKey}`,
            throughSeq: seq,
            rev: JSON.stringify(gateway.historyPayload.messages),
            resetRequired: false,
          },
        };
      }
      return await originalRequest(method, params);
    });

    let first!: ReturnType<typeof result.current.loadEntryWindow>;
    let second!: ReturnType<typeof result.current.loadEntryWindow>;
    act(() => {
      first = result.current.loadEntryWindow({ entryId: "entry-a", entryTs: 10_000 });
      second = result.current.loadEntryWindow({ entryId: "entry-b", entryTs: 20_000 });
    });
    await waitFor(() => expect(gateway.request.mock.calls.filter(([method, params]) =>
      method === "chat.history.page" && "aroundEntryId" in params,
    )).toHaveLength(2));

    let secondResolution: Awaited<typeof second> | undefined;
    await act(async () => {
      gates["entry-b"].resolve();
      secondResolution = await second;
    });
    expect(secondResolution).toEqual({
      state: "found",
      resolvedTarget: { entryId: "entry-b", entryTs: 20_000 },
    });

    await act(async () => {
      gates["entry-a"].resolve();
      await first;
    });
    await waitFor(() => expect(result.current.messages.some((message) =>
      message.entryLocators?.some((locator) => locator.entryId === "entry-b"),
    )).toBe(true));
    expect(result.current.messages.some((message) =>
      message.entryLocators?.some((locator) => locator.entryId === "entry-a"),
    )).toBe(false);
  });

  it("returns a summarised entry resolution without issuing a second fetch", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:summarised-entry";
    gateway.historyPayload = {
      messages: historyRows("tail", 30),
      status: null,
      activeRunId: null,
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const before = result.current.messages;
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "chat.history.page" && params.aroundEntryId === "summarised-entry") {
        return {
          ok: true,
          payload: {
            messages: [],
            resolution: {
              state: "summarised",
              compaction: {
                operationId: "operation-7",
                compactionEntryId: "compaction-entry-7",
              },
            },
          },
        };
      }
      return await originalRequest(method, params);
    });

    let resolution: Awaited<ReturnType<typeof result.current.loadEntryWindow>> | undefined;
    await act(async () => {
      resolution = await result.current.loadEntryWindow({ entryId: "summarised-entry" });
      await Promise.resolve();
    });

    expect(resolution).toEqual({
      state: "summarised",
      compaction: {
        operationId: "operation-7",
        compactionEntryId: "compaction-entry-7",
      },
    });
    expect(result.current.messages).toBe(before);
    expect(gateway.request.mock.calls.filter(([method, params]) =>
      method === "chat.history.page" &&
      (params as Record<string, unknown>).aroundEntryId === "summarised-entry",
    )).toHaveLength(1);
  });

  it("drops disconnected older pages when an oversized delta resets the recent window", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:oversized-delta";
    gateway.historyPayload = {
      messages: historyRows("row", 300),
      status: null,
      activeRunId: null,
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.loadOlder();
    });
    expect(gateway.request.mock.calls.filter(([method, params]) =>
      method === "chat.history.page" &&
      (params as Record<string, unknown>).before === 126,
    )).toHaveLength(1);

    gateway.historyPayload = {
      messages: historyRows("row", 500),
      status: null,
      activeRunId: null,
    };
    act(() => gateway.emitStatus("connected"));

    await waitFor(() => {
      expect(result.current.messages.at(-1)?.messageId).toBe("row-500");
      expect(result.current.messages[0]?.messageId).toBe("row-326");
    });
    await act(async () => {
      await result.current.loadOlder();
    });
    expect(gateway.request.mock.calls.filter(([method, params]) =>
      method === "chat.history.page" &&
      (params as Record<string, unknown>).before === 326,
    )).toHaveLength(1);
  });

  it("detaches an old session coordinator without blocking or overwriting the new chat", async () => {
    const gateway = new MockGatewayClient();
    const sessionA = "agent:test:aa:epoch-a";
    const sessionB = "agent:test:aa:epoch-b";
    let releaseA: (() => void) | undefined;
    gateway.historyPageGatesBySession.set(sessionA, new Promise<void>((resolve) => {
      releaseA = resolve;
    }));

    const { result, rerender } = renderHook(
      ({ activeSession }: { activeSession: string }) =>
        useChatSync(activeSession, { agentId: "test" }),
      {
        initialProps: { activeSession: sessionA },
        wrapper: createWrapper(gateway),
      },
    );
    await waitFor(() => expect(gateway.historyPageRequestsInFlight).toBe(1));

    gateway.historyPayload = {
      messages: [{
        role: "assistant",
        content: "Only chat B may apply this row.",
        __playerOne: { id: "chat-b-row", seq: 1 },
      }],
      status: null,
      activeRunId: null,
    };
    rerender({ activeSession: sessionB });

    await waitFor(() => {
      expect(JSON.stringify(result.current.messages)).toContain("Only chat B may apply this row");
    });
    expect(gateway.maxHistoryPageRequestsInFlight).toBe(2);
    expect(gateway.request.mock.calls).toContainEqual([
      "chat.history.page",
      expect.objectContaining({ sessionKey: sessionB }),
    ]);

    await act(async () => {
      releaseA?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(JSON.stringify(result.current.messages)).toContain("Only chat B may apply this row");
    expect(result.current.messages).toHaveLength(1);
  });

  it("keeps a new session's older-page lock when the old session finishes late", async () => {
    const gateway = new MockGatewayClient();
    const sessionA = "agent:test:aa:older-flight-a";
    const sessionB = "agent:test:aa:older-flight-b";
    gateway.historyPayload = {
      messages: historyRows("chat-a", 200),
      status: null,
      activeRunId: null,
    };

    const { result, rerender } = renderHook(
      ({ activeSession }: { activeSession: string }) =>
        useChatSync(activeSession, { agentId: "test" }),
      {
        initialProps: { activeSession: sessionA },
        wrapper: createWrapper(gateway),
      },
    );
    await waitFor(() => {
      expect(result.current.isLoadingHistory).toBe(false);
      expect(result.current.hasMoreOlder).toBe(true);
    });

    const gateA = deferred();
    gateway.historyPageGatesBySession.set(sessionA, gateA.promise);
    let loadA!: Promise<number>;
    act(() => {
      loadA = result.current.loadOlder();
    });
    await waitFor(() => {
      expect(gateway.request.mock.calls.filter(([method, params]) =>
        method === "chat.history.page" &&
        (params as Record<string, unknown>).sessionKey === sessionA &&
        "before" in (params as Record<string, unknown>),
      )).toHaveLength(1);
    });

    gateway.historyPayload = {
      messages: historyRows("chat-b", 200),
      status: null,
      activeRunId: null,
    };
    rerender({ activeSession: sessionB });
    await waitFor(() => {
      expect(JSON.stringify(result.current.messages)).toContain("chat-b 200");
      expect(result.current.hasMoreOlder).toBe(true);
    });

    const gateB = deferred();
    gateway.historyPageGatesBySession.set(sessionB, gateB.promise);
    let loadB!: Promise<number>;
    act(() => {
      loadB = result.current.loadOlder();
    });
    const olderCallsForB = () => gateway.request.mock.calls.filter(([method, params]) =>
      method === "chat.history.page" &&
      (params as Record<string, unknown>).sessionKey === sessionB &&
      "before" in (params as Record<string, unknown>),
    );
    await waitFor(() => expect(olderCallsForB()).toHaveLength(1));

    await act(async () => {
      gateA.resolve();
      await loadA;
    });

    let blockedLoad = -1;
    await act(async () => {
      blockedLoad = await result.current.loadOlder();
    });
    expect(blockedLoad).toBe(0);
    expect(olderCallsForB()).toHaveLength(1);

    await act(async () => {
      gateB.resolve();
      await loadB;
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(200));
    const ids = result.current.messages.map((message) => message.messageId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => id?.startsWith("chat-b-"))).toBe(true);
  });

  // Seqs 1-4 are the session-open markers (model and thinking switches), which
  // the runtime suppresses, so a chat's first prompt is seq 5.
  const promptAfterOpenMarkers = () => [
    { role: "user", content: "The first prompt.", __playerOne: { id: "first-prompt", seq: 5 } },
    { role: "assistant", content: "Its reply.", __playerOne: { id: "first-reply", seq: 6 } },
  ];
  const olderPageCalls = (gateway: MockGatewayClient) =>
    gateway.request.mock.calls.filter(([method, params]) =>
      method === "chat.history.page" && "before" in (params as Record<string, unknown>),
    );

  it.each([
    ["the atomic open", true],
    ["a recent-window page", false],
  ])("knows %s holds the start of history when nothing renders below it", async (_label, atomicOpen) => {
    const gateway = new MockGatewayClient();
    if (atomicOpen) gateway.features = { methods: ["sessions.messages.open"], events: [] };
    gateway.backwardHasMoreFromListedRows = true;
    gateway.historyPayload = { messages: promptAfterOpenMarkers(), status: null, activeRunId: null };
    const { result } = renderHook(
      () => useChatSync(`agent:test:aa:nothing-below-${atomicOpen ? "open" : "page"}`, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => {
      expect(result.current.isLoadingHistory).toBe(false);
      expect(result.current.messages).toHaveLength(2);
    });
    expect(gateway.request.mock.calls.some(([method]) =>
      method === (atomicOpen ? "sessions.messages.open" : "chat.history.page"),
    )).toBe(true);

    // hasMore false says seqs 1-4 render nothing, so there is no older page
    // to wait for: Thread's prefill hold never arms, and nothing is fetched.
    expect(result.current.hasMoreOlder).toBe(false);
    let loaded = -1;
    await act(async () => {
      loaded = await result.current.loadOlder();
    });
    expect(loaded).toBe(0);
    expect(olderPageCalls(gateway)).toHaveLength(0);
  });

  it("stops at an older page with rows that says nothing older renders, without an empty page after it", async () => {
    // 3004777e and 8885b3a2, the review of 2026-10-13: the last real page came
    // back with rows and hasMore false, and the client still sent `before:3`
    // and got nothing. Seqs 1-4 are the session-open markers here.
    const gateway = new MockGatewayClient();
    gateway.backwardHasMoreFromListedRows = true;
    gateway.historyPayload = {
      messages: Array.from({ length: 250 }, (_, index) => ({
        role: index % 2 === 0 ? "user" : "assistant",
        content: `row ${index + 5}`,
        __playerOne: { id: `row-${index + 5}`, seq: index + 5 },
      })),
      status: null,
      activeRunId: null,
    };
    const { result } = renderHook(
      () => useChatSync("agent:test:aa:last-page-has-rows", { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    expect(result.current.hasMoreOlder).toBe(true);
    const openingFirst = result.current.messages[0]?.messageId;

    let loaded = -1;
    await act(async () => {
      loaded = await result.current.loadOlder();
    });
    expect(loaded).toBeGreaterThan(0);
    expect(result.current.messages[0]?.messageId).toBe("row-5");
    expect(result.current.messages).toHaveLength(250);
    expect(result.current.messages.some((message) => message.messageId === openingFirst)).toBe(true);
    // The floor reached 1 in the commit that brought the page.
    expect(result.current.hasMoreOlder).toBe(false);

    await act(async () => {
      loaded = await result.current.loadOlder();
    });
    expect(loaded).toBe(0);
    expect(olderPageCalls(gateway)).toHaveLength(1);
  });

  it("still asks for the older page when the server cannot rule out a row below the window", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    gateway.historyPayload = { messages: promptAfterOpenMarkers(), status: null, activeRunId: null };
    const { result } = renderHook(
      () => useChatSync("agent:test:aa:maybe-below", { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => {
      expect(result.current.isLoadingHistory).toBe(false);
      expect(result.current.messages).toHaveLength(2);
    });
    expect(result.current.hasMoreOlder).toBe(true);

    // The page below comes back empty, which proves the start of history the
    // slower way: the floor drops to 1 and the chat stops asking.
    await act(async () => {
      await result.current.loadOlder();
    });
    expect(olderPageCalls(gateway)).toEqual([
      ["chat.history.page", expect.objectContaining({ before: 5 })],
    ]);
    await waitFor(() => expect(result.current.hasMoreOlder).toBe(false));
    expect(result.current.messages.map((message) => message.messageId)).toEqual([
      "first-prompt",
      "first-reply",
    ]);
  });

  it("keeps the terminal sync promise pending until a third queued repair drains", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:three-job-drain";
    const onRunComplete = vi.fn();
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test", onRunComplete }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-three-job-drain",
        stream: "lifecycle",
        data: { phase: "start" },
      });
    });

    const deltaCalls = () => gateway.request.mock.calls.filter(([method, params]) =>
      method === "chat.history.page" && "after" in (params as Record<string, unknown>),
    );
    const initialDeltaCalls = deltaCalls().length;
    const firstGate = deferred();
    gateway.historyPageGate = firstGate.promise;
    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-three-job-drain",
        stream: "lifecycle",
        data: { phase: "end" },
      });
    });
    await waitFor(() => expect(deltaCalls()).toHaveLength(initialDeltaCalls + 1));

    const secondGate = deferred();
    gateway.historyPageGate = secondGate.promise;
    await act(async () => {
      gateway.emitStatus("connected");
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      firstGate.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(deltaCalls()).toHaveLength(initialDeltaCalls + 2));
    expect(onRunComplete).not.toHaveBeenCalled();

    const thirdGate = deferred();
    gateway.historyPageGate = thirdGate.promise;
    await act(async () => {
      gateway.emitStatus("connected");
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      secondGate.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(deltaCalls()).toHaveLength(initialDeltaCalls + 3));
    expect(onRunComplete).not.toHaveBeenCalled();

    gateway.historyPageGate = null;
    await act(async () => {
      thirdGate.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(onRunComplete).toHaveBeenCalledTimes(1));
  });

  it("re-subscribes to targeted message bodies before reconnect catch-up", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:targeted-reconnect";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const subscriptionsBefore = gateway.request.mock.calls.filter(([method, params]) =>
      method === "sessions.messages.subscribe" &&
      (params as Record<string, unknown>).key === sessionKey,
    ).length;

    act(() => {
      gateway.emitStatus("connected");
    });
    await waitFor(() => {
      const calls = gateway.request.mock.calls;
      let subscribeIndex = -1;
      let pageIndex = -1;
      calls.forEach(([method, params], index) => {
        if (
          method === "sessions.messages.subscribe" &&
          (params as Record<string, unknown>).key === sessionKey
        ) subscribeIndex = index;
        if (method === "chat.history.page") pageIndex = index;
      });
      expect(subscribeIndex).toBeGreaterThanOrEqual(0);
      expect(pageIndex).toBeGreaterThan(subscribeIndex);
    });
    expect(gateway.request.mock.calls.filter(([method, params]) =>
      method === "sessions.messages.subscribe" &&
      (params as Record<string, unknown>).key === sessionKey,
    ).length).toBeGreaterThan(subscriptionsBefore);
  });

  it("renders an accepted outgoing card, then receives the reply as an ordinary queued turn", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:main:aa:live-team-chat";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "main" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const teamChat = {
      threadId: "thread-live",
      fromAgentId: "main",
      fromSessionKey: sessionKey,
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:subagent:a2a-thread-live",
      deliveryMode: "wake",
      direction: "outgoing",
      runId: "target-run",
    };

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "source-run",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("session.tool", {
        sessionKey,
        runId: "source-run",
        stream: "tool",
        data: {
          phase: "result",
          name: "agent_chat",
          toolCallId: "call-live",
          teamChatMessages: [{ message: "Can you check this?", teamChat }],
        },
      });
      // Initiating clients receive the same frame on `agent`; the duplicate
      // must not add a second outgoing card.
      gateway.emit("agent", {
        sessionKey,
        runId: "source-run",
        stream: "tool",
        data: {
          phase: "result",
          name: "agent_chat",
          toolCallId: "call-live",
          teamChatMessages: [{ message: "Can you check this?", teamChat }],
        },
      });
    });

    expect(result.current.isRunning).toBe(true);
    expect(result.current.messages.filter((message) => message.teamChat)).toMatchObject([
      {
        content: "Can you check this?",
        messageId: "live-team-chat:call-live:0",
        teamChat: { direction: "outgoing", runId: "target-run" },
      },
    ]);

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-outgoing",
        messageSeq: 8,
        message: {
          role: "user",
          content: "Can you check this?",
          timestamp: Date.now(),
          teamChat,
          __playerOne: { id: "durable-outgoing", seq: 8 },
        },
      });
    });

    expect(result.current.messages.filter((message) => message.teamChat)).toMatchObject([
      {
        content: "Can you check this?",
        messageId: "durable-outgoing",
        transcriptSeqs: [8],
      },
    ]);

    const incomingTeamChat = {
      ...teamChat,
      fromAgentId: "researcher",
      fromSessionKey: teamChat.toSessionKey,
      toAgentId: "main",
      toSessionKey: sessionKey,
      direction: "incoming",
    };
    const durableIncoming = {
      role: "user",
      content: "I checked it.",
      timestamp: Date.now(),
      teamChat: incomingTeamChat,
      __playerOne: { id: "durable-incoming", seq: 9 },
    };
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-incoming",
        messageSeq: 9,
        message: durableIncoming,
      });
    });
    expect(result.current.messages.filter((message) => message.teamChat)).toMatchObject([
      { messageId: "durable-outgoing", teamChat: { direction: "outgoing" } },
      {
        content: "I checked it.",
        messageId: "durable-incoming",
        teamChat: { direction: "incoming", runId: "target-run" },
      },
    ]);
    gateway.historyPayload = {
      messages: [
        {
          role: "user",
          content: "Can you check this?",
          timestamp: Date.now(),
          teamChat,
          __playerOne: { id: "durable-outgoing", seq: 8 },
        },
        durableIncoming,
      ],
      status: null,
      activeRunId: null,
    };
    let releaseHistory: (() => void) | undefined;
    gateway.historyPageGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "source-run",
        stream: "lifecycle",
        data: { phase: "end" },
      });
    });

    // The terminal refresh is still in flight; the incoming preview must stay
    // visible rather than blinking out until history catches up.
    expect(result.current.messages.filter((message) => message.teamChat)).toHaveLength(2);
    await act(async () => {
      releaseHistory?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    gateway.historyPageGate = null;
    await waitFor(() => {
      const cards = result.current.messages.filter((message) => message.teamChat);
      expect(cards).toHaveLength(2);
      expect(cards.map((message) => message.messageId)).toEqual([
        "durable-outgoing",
        "durable-incoming",
      ]);
    });
  });

  it("retires a live preview whose durable push arrived with drifted text", async () => {
    // The durable row's text can drift from the tool descriptor's (asymmetric
    // client-side transforms, e.g. attachment-manifest stripping on one path).
    // Preview and durable share their assistant-ui id via the exchange tuple,
    // so a missed retirement here renders duplicate cards (and used to crash
    // assistant-ui outright with a duplicate id).
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:main:aa:drifted-push";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "main" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const teamChat = {
      threadId: "thread-drift",
      fromAgentId: "main",
      fromSessionKey: sessionKey,
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:subagent:a2a-thread-drift",
      deliveryMode: "wake",
      direction: "outgoing",
      runId: "drift-run",
    };
    act(() => {
      gateway.emit("session.tool", {
        sessionKey,
        runId: "source-run",
        stream: "tool",
        data: {
          phase: "result",
          name: "agent_chat",
          toolCallId: "call-drift",
          teamChatMessages: [{ message: "Can you check this?", teamChat }],
        },
      });
    });
    expect(result.current.messages.filter((message) => message.teamChat)).toMatchObject([
      { messageId: "live-team-chat:call-drift:0" },
    ]);

    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-drift",
        messageSeq: 8,
        message: {
          role: "user",
          content: "Can you check this? (drifted by a client-side transform)",
          timestamp: Date.now(),
          teamChat,
          __playerOne: { id: "durable-drift", seq: 8 },
        },
      });
    });

    const cards = result.current.messages.filter((message) => message.teamChat);
    expect(cards).toMatchObject([
      {
        content: "Can you check this? (drifted by a client-side transform)",
        messageId: "durable-drift",
      },
    ]);
  });

  it("retires a live preview whose durable row arrives with drifted text via a history fetch", async () => {
    // Same drift as above, but the durable row lands through a (non-terminal)
    // reconnect fetch instead of a session.message push -- exercising the
    // fetch-side retirement loop.
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:main:aa:drifted-fetch";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "main" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const teamChat = {
      threadId: "thread-drift-fetch",
      fromAgentId: "main",
      fromSessionKey: sessionKey,
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:subagent:a2a-thread-drift-fetch",
      deliveryMode: "wake",
      direction: "outgoing",
      runId: "drift-fetch-run",
    };
    act(() => {
      gateway.emit("session.tool", {
        sessionKey,
        runId: "source-run",
        stream: "tool",
        data: {
          phase: "result",
          name: "agent_chat",
          toolCallId: "call-drift-fetch",
          teamChatMessages: [{ message: "Can you check this?", teamChat }],
        },
      });
    });
    expect(result.current.messages.filter((message) => message.teamChat)).toMatchObject([
      { messageId: "live-team-chat:call-drift-fetch:0" },
    ]);

    gateway.historyPayload = {
      messages: [
        {
          role: "user",
          content: "Can you check this? (drifted by a client-side transform)",
          timestamp: Date.now(),
          teamChat,
          __playerOne: { id: "durable-drift-fetch", seq: 4 },
        },
      ],
      status: null,
      activeRunId: null,
    };
    act(() => {
      gateway.emitStatus("connected");
    });

    await waitFor(() => {
      const cards = result.current.messages.filter((message) => message.teamChat);
      expect(cards).toMatchObject([
        {
          content: "Can you check this? (drifted by a client-side transform)",
          messageId: "durable-drift-fetch",
        },
      ]);
    });
  });

  it("keeps pushed team-chat rows through a stale fetch and deduplicates the history echo", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:main:aa:pushed-team-chat";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "main" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    let releaseHistory: (() => void) | undefined;
    gateway.historyPageGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    act(() => {
      gateway.emitStatus("connected");
    });

    const durableMessage = {
      role: "user",
      content: "Here is the reply.",
      timestamp: Date.now(),
      teamChat: {
        threadId: "thread-pushed",
        fromAgentId: "researcher",
        fromSessionKey: "agent:researcher:subagent:a2a-thread-pushed",
        toAgentId: "main",
        toSessionKey: sessionKey,
        deliveryMode: "wake",
        direction: "incoming",
        runId: "reply-run",
      },
      __playerOne: { id: "durable-incoming", seq: 12 },
    };
    act(() => {
      gateway.emit("session.message", { sessionKey, message: durableMessage });
      gateway.emit("session.message", { sessionKey, message: durableMessage });
      gateway.emit("session.message", {
        sessionKey: "agent:other:main",
        message: { ...durableMessage, __playerOne: { id: "wrong-session", seq: 1 } },
      });
      gateway.emit("session.message", {
        sessionKey,
        message: {
          role: "assistant",
          content: "ordinary transcript append",
          __playerOne: { id: "ordinary", seq: 13 },
        },
      });
    });
    expect(result.current.messages.filter((message) => message.teamChat)).toHaveLength(1);

    await act(async () => {
      releaseHistory?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.messages.filter((message) => message.teamChat)).toHaveLength(1);

    const pageCallsBeforeAuthoritativeRemoval = gateway.request.mock.calls
      .filter(([method]) => method === "chat.history.page").length;
    // Empty history alone is not proof that a persisted push vanished: an
    // in-flight page can be stale. A lineage change is the server's explicit
    // proof of a rewrite and promotes this delta to one authoritative reset.
    gateway.historyPayload = {
      messages: [],
      status: null,
      activeRunId: null,
      lineage: "lineage-after-authoritative-rewrite",
    };
    act(() => {
      gateway.emitStatus("connected");
    });
    await waitFor(() => {
      const pageCalls = gateway.request.mock.calls
        .filter(([method]) => method === "chat.history.page").length;
      expect(pageCalls).toBeGreaterThan(pageCallsBeforeAuthoritativeRemoval);
      expect(result.current.messages.filter((message) => message.teamChat)).toHaveLength(0);
    });

    act(() => {
      gateway.emit("session.message", { sessionKey, message: durableMessage });
    });
    expect(result.current.messages.filter((message) => message.teamChat)).toHaveLength(1);

    gateway.historyPageGate = null;
    gateway.historyPayload = { messages: [durableMessage], status: null, activeRunId: null };
    act(() => {
      gateway.emitStatus("connected");
    });
    await waitFor(() => {
      expect(result.current.messages.filter((message) => message.teamChat)).toHaveLength(1);
      expect(result.current.messages.find((message) => message.teamChat)?.messageId)
        .toBe("durable-incoming");
    });
  });

  it("stops processing instantly when the runtime broadcasts an abort", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-abort";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    // A run is live (adopted via the agent lifecycle:start path).
    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-1",
        stream: "lifecycle",
        data: { phase: "start" },
      });
    });
    expect(result.current.isRunning).toBe(true);

    // The runtime aborts the run (user Stop elsewhere, or a gateway-initiated
    // stop) and broadcasts it on the "chat" channel with a reason. The spinner
    // must drop immediately, without waiting for a lifecycle:end.
    act(() => {
      gateway.emit("chat", {
        sessionKey,
        runId: "run-1",
        state: "aborted",
        abortReason: "candidate_timeout",
      });
    });

    await waitFor(() => {
      expect(result.current.isRunning).toBe(false);
    });
  });

  it("ignores an abort broadcast for a different run", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-abort-other";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-active",
        stream: "lifecycle",
        data: { phase: "start" },
      });
    });
    expect(result.current.isRunning).toBe(true);

    // Abort for a stale/unrelated run id must not tear down the live run.
    act(() => {
      gateway.emit("chat", {
        sessionKey,
        runId: "run-stale",
        state: "aborted",
        abortReason: "user_stop",
      });
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(result.current.isRunning).toBe(true);
  });

  it("steers the next queued item mid-run instead of draining it as a new turn", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-6";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      result.current.pauseQueue();
    });

    await act(async () => {
      await result.current.sendMessage("first");
      await result.current.sendMessage("second");
    });

    act(() => {
      result.current.resumeQueue();
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: expect.stringContaining("first") }),
      );
    });
    const firstCall = gateway.request.mock.calls.find(
      ([method, params]) =>
        method === "agent" &&
        String((params as { message?: unknown } | undefined)?.message).includes("first"),
    );
    const firstId = (firstCall?.[1] as { idempotencyKey?: string } | undefined)?.idempotencyKey;
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-first",
        messageSeq: 1,
        message: {
          role: "user",
          content: "first",
          timestamp: Date.now(),
          __playerOne: {
            id: "durable-first",
            seq: 1,
            clientMessageId: firstId,
          },
        },
      });
    });

    act(() => {
      gateway.emitStatus("connected");
    });

    // "second" must never start a fresh `agent` run while "first"'s run is
    // live -- it is steered into that run via chat.send instead.
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ message: expect.stringContaining("second") }),
      );
    });
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("second") }),
    );
    const steerCall = gateway.request.mock.calls.find(
      ([method, params]) =>
        method === "chat.send" &&
        String((params as { message?: unknown } | undefined)?.message).includes("second"),
    );
    const steerId = (steerCall?.[1] as { idempotencyKey?: string } | undefined)?.idempotencyKey;
    expect(steerId).toBeTruthy();

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "end",
        runId: "run-2",
      });
    });

    // Run end does not prove that a deferred follow-up was persisted. Keep the
    // row without re-sending it until the runtime publishes the durable turn.
    expect(result.current.queuedCount).toBe(1);
    expect(result.current.queuedMessages[0]?.status).toBe("delivering");
    act(() => {
      gateway.emit("session.message", {
        sessionKey,
        messageId: "durable-second",
        messageSeq: 2,
        message: {
          role: "user",
          content: "second",
          timestamp: Date.now(),
          __playerOne: {
            id: "durable-second",
            seq: 2,
            clientMessageId: steerId,
          },
        },
      });
    });
    await waitFor(() => expect(result.current.queuedCount).toBe(0));
    expect(gateway.request).not.toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: expect.stringContaining("second") }),
    );
  });

  it("submits every currently deliverable item in one steering batch", async () => {
    const gateway = new MockGatewayClient();
    const gate = deferred();
    gateway.chatSendGate = gate.promise;
    const sessionKey = "agent:test:aa:steer-batch";
    seedPausedQueue(sessionKey, [
      { id: "batch-first", text: "first" },
      { id: "batch-second", text: "second" },
      { id: "batch-third", text: "third" },
    ]);
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      result.current.resumeQueue();
    });

    await waitFor(() => {
      expect(gateway.maxChatSendRequestsInFlight).toBe(2);
    });
    const batchCalls = gateway.request.mock.calls.filter(([method]) => method === "chat.send");
    expect(batchCalls.map(([, params]) => params.message)).toEqual(["second", "third"]);

    await act(async () => {
      gate.resolve();
      await gate.promise;
    });
  });

  it("applies a queued settings boundary before dispatching the following message", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-settings-boundary";
    const order: string[] = [];
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent") order.push("message");
      return await originalRequest(method, params);
    });
    const applyQueuedSessionSettings = vi.fn(async () => {
      order.push("settings");
      return true;
    });
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test", applyQueuedSessionSettings }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "old-model-run",
      });
    });
    expect(result.current.isRunning).toBe(true);

    act(() => {
      expect(result.current.enqueueSessionSettingsChange({
        model: "anthropic/claude-sonnet-4-6",
      })).toBe(true);
    });
    await act(async () => {
      await result.current.sendMessage("answer this on the selected model");
    });

    expect(result.current.queuedMessages.map((item) => item.kind)).toEqual([
      "session-settings",
      "message",
    ]);
    expect(gateway.request).not.toHaveBeenCalledWith(
      "chat.send",
      expect.objectContaining({ message: "answer this on the selected model" }),
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "end",
        runId: "old-model-run",
      });
    });

    await waitFor(() => {
      expect(applyQueuedSessionSettings).toHaveBeenCalledWith(sessionKey, {
        model: "anthropic/claude-sonnet-4-6",
      });
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: "answer this on the selected model" }),
      );
    });
    expect(order).toEqual(["settings", "message"]);
  });

  it("places the single settings boundary ahead of messages waiting for the next turn", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:settings-before-waiting-message";
    const { result } = renderHook(
      () => useChatSync(sessionKey, {
        agentId: "test",
        applyQueuedSessionSettings: async () => true,
      }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "active-before-model-change",
      });
    });
    await act(async () => {
      await result.current.sendMessage(
        "use the selected model for this image",
        undefined,
        [{ mimeType: "image/png", content: "aW1hZ2U=", fileName: "image.png" }],
      );
    });
    expect(result.current.queuedMessages.map((item) => item.kind)).toEqual(["message"]);

    act(() => {
      result.current.enqueueSessionSettingsChange({ model: "openai/gpt-5.4" });
      result.current.enqueueSessionSettingsChange({ model: "anthropic/claude-sonnet-4-6" });
    });

    expect(result.current.queuedMessages.map((item) => item.kind)).toEqual([
      "session-settings",
      "message",
    ]);
    expect(result.current.queuedMessages.filter((item) => item.kind === "session-settings"))
      .toEqual([expect.objectContaining({
        patch: { model: "anthropic/claude-sonnet-4-6" },
      })]);
    expect(gateway.request).not.toHaveBeenCalledWith("chat.send", expect.anything());
  });

  it("steers a reference-only attachment into the running turn instead of waiting", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:attachment-steers-mid-run";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "active-run-for-attachment-steer",
      });
    });

    // A photo is now just a manifest path, so it interrupts like any text
    // message. It used to be held back for a fresh turn, which was correct only
    // while an attachment meant inline bytes the runtime had to build a turn
    // around.
    await act(async () => {
      await result.current.sendMessage(
        appendAttachmentManifest("look at this now", [{
          workspaceId: "workspace-test",
          path: "attachments/urgent.png",
          fileName: "urgent.png",
          mimeType: "image/png",
          size: 512,
        }]),
        undefined,
        [{
          mimeType: "image/png",
          fileName: "urgent.png",
          workspaceId: "workspace-test",
          path: "attachments/urgent.png",
          size: 512,
        }],
      );
    });

    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({
          sessionKey,
          message: expect.stringContaining("attachments/urgent.png"),
        }),
      );
    });
  });

  it("steers a short voice note into the running turn, carrying its reference", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:short-voice-note-steers";
    const voiceRef = {
      mimeType: "audio/webm",
      fileName: "recording.webm",
      workspaceId: "workspace-test",
      path: "attachments/recording.webm",
      size: 64_000,
      origin: "voice-recorder" as const,
    };
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("sessions.changed", {
        sessionKey,
        phase: "start",
        runId: "active-run-for-voice-steer",
      });
    });

    await act(async () => {
      await result.current.sendMessage(
        appendAttachmentManifest("", [voiceRef]),
        undefined,
        [voiceRef],
      );
    });

    // Short enough to skip the segmented pipeline, so it takes the ordinary
    // path and steers. The reference travels with it -- no bytes -- because the
    // runtime decodes it into text on arrival.
    await waitFor(() => {
      const steer = gateway.request.mock.calls.find(([method]) => method === "chat.send");
      expect(steer).toBeDefined();
      const params = steer![1] as { attachments?: Array<{ path?: string; content?: unknown }> };
      expect(params.attachments?.[0]?.path).toBe("attachments/recording.webm");
      expect(params.attachments?.[0]?.content).toBeUndefined();
    });
    expect(gateway.request).not.toHaveBeenCalledWith("chat.appendMessage", expect.anything());
  });

  it("keeps one idle settings boundary and updates it until the next message", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:idle-session-settings-boundary";
    const order: string[] = [];
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent") order.push("message");
      return await originalRequest(method, params);
    });
    const applyQueuedSessionSettings = vi.fn(async () => {
      order.push("settings");
      return true;
    });
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test", applyQueuedSessionSettings }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      expect(result.current.enqueueSessionSettingsChange({ model: "openai/gpt-5.4" })).toBe(true);
    });
    const firstId = result.current.queuedMessages[0]?.id;
    expect(firstId).toBeDefined();
    expect(result.current.queuedMessages).toEqual([{
      kind: "session-settings",
      id: firstId,
      patch: { model: "openai/gpt-5.4" },
      status: undefined,
    }]);

    act(() => {
      result.current.enqueueSessionSettingsChange({ model: "anthropic/claude-sonnet-4-6" });
      result.current.enqueueSessionSettingsChange({ thinkingLevel: "high" });
    });
    expect(result.current.queuedMessages).toEqual([{
      kind: "session-settings",
      id: firstId,
      patch: {
        model: "anthropic/claude-sonnet-4-6",
        thinkingLevel: "high",
      },
      status: undefined,
    }]);

    await act(async () => {
      await Promise.resolve();
    });
    expect(applyQueuedSessionSettings).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.sendMessage("use the pending model");
    });

    expect(applyQueuedSessionSettings).toHaveBeenCalledTimes(1);
    expect(applyQueuedSessionSettings).toHaveBeenCalledWith(sessionKey, {
      model: "anthropic/claude-sonnet-4-6",
      thinkingLevel: "high",
    });
    expect(gateway.request).toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({ message: "use the pending model" }),
    );
    expect(order).toEqual(["settings", "message"]);
  });

  it("ignores an out-of-order chat.activity poll that resolves after a direct sessions.patch applies", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:direct-patch-newest-wins";
    let resolveStaleActivity!: (value: unknown) => void;
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation((method, params) => {
      if (method === "chat.activity") {
        return new Promise((resolve) => {
          resolveStaleActivity = resolve;
        });
      }
      return originalRequest(method, params);
    });
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(resolveStaleActivity).toBeTypeOf("function"));

    // Direct idle sessions.patch completes while the earlier chat.activity poll is still in flight.
    act(() => {
      result.current.notifyDirectSessionSettingsApplied({
        modelOverride: "anthropic/claude-opus-5-5",
        thinkingLevel: "high",
        thinkingLevelIsOverride: true,
        thinkingLevelSource: "session",
      });
    });
    expect(result.current.modelOverride).toBe("anthropic/claude-opus-5-5");

    // The stale chat.activity poll lands out of order with the old model and must NOT revert the applied pick.
    await act(async () => {
      resolveStaleActivity({
        ok: true,
        payload: {
          status: "idle",
          providerOverride: "openai",
          modelOverride: "gpt-6",
          thinkingLevel: "low",
        },
      });
      await Promise.resolve();
    });

    expect(result.current.modelOverride).toBe("anthropic/claude-opus-5-5");
    expect(result.current.sessionThinkingLevel).toBe("high");
  });

  it("takes a field off the waiting settings boundary when a change sets it to undefined (B53)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:settings-boundary-drops-level";
    const applyQueuedSessionSettings = vi.fn(async () => true);
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test", applyQueuedSessionSettings }),
      { wrapper: createWrapper(gateway) },
    );

    // A level queued for one model, then a switch to a model without it: the
    // switch must not carry the level for the runtime to clamp.
    act(() => {
      result.current.enqueueSessionSettingsChange({ thinkingLevel: "xhigh" });
      result.current.enqueueSessionSettingsChange({ model: "openai/gpt-5.4", thinkingLevel: undefined });
    });
    const controls = result.current.queuedMessages.filter((item) => item.kind === "session-settings");
    expect(controls).toHaveLength(1);
    expect(Object.keys((controls[0] as { patch: Record<string, unknown> }).patch)).toEqual(["model"]);

    // A boundary left with nothing to change goes.
    act(() => {
      result.current.enqueueSessionSettingsChange({ model: undefined });
    });
    expect(result.current.queuedMessages.filter((item) => item.kind === "session-settings")).toEqual([]);
  });

  it("reuses the settings boundary when the picker changes while it is applying", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:applying-session-settings-boundary";
    const order: string[] = [];
    const originalRequest = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent") order.push("message");
      return await originalRequest(method, params);
    });
    let resolveFirst!: (applied: boolean) => void;
    let firstApply = true;
    const applyQueuedSessionSettings = vi.fn(async (
      _key: string,
      patch: Record<string, unknown>,
    ) => {
      order.push(`settings:${String(patch.model)}`);
      if (!firstApply) return true;
      firstApply = false;
      return await new Promise<boolean>((resolve) => {
        resolveFirst = resolve;
      });
    });
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test", applyQueuedSessionSettings }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      result.current.enqueueSessionSettingsChange({ model: "openai/gpt-5.4" });
    });
    const settingsId = result.current.queuedMessages[0]?.id;
    let sending!: Promise<void>;
    act(() => {
      sending = result.current.sendMessage("wait for the latest model");
    });
    await waitFor(() => expect(applyQueuedSessionSettings).toHaveBeenCalledTimes(1));

    act(() => {
      result.current.enqueueSessionSettingsChange({ model: "anthropic/claude-sonnet-4-6" });
    });
    expect(result.current.queuedMessages.filter((item) => item.kind === "session-settings"))
      .toEqual([{
        kind: "session-settings",
        id: settingsId,
        patch: { model: "anthropic/claude-sonnet-4-6" },
        status: "applying",
      }]);

    await act(async () => {
      resolveFirst(true);
      await sending;
    });
    await waitFor(() => {
      expect(applyQueuedSessionSettings).toHaveBeenCalledTimes(2);
      expect(gateway.request).toHaveBeenCalledWith(
        "agent",
        expect.objectContaining({ message: "wait for the latest model" }),
      );
    });
    expect(order).toEqual([
      "settings:openai/gpt-5.4",
      "settings:anthropic/claude-sonnet-4-6",
      "message",
    ]);
  });

  it("fires onToolComplete for a tool whose result arrives without a start event", async () => {
    // Regression: a preview_url completing in a resumed/post-yield run can have
    // its "start" event missed (arrives before adoption or out of order). The
    // handler used to require the recorded start (`existing`) and silently drop
    // the completion, so the preview pane never switched to the new mount. The
    // completion must still fire; the runtime omits args on "result", so the
    // consumer recovers the url from the result.
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-preview-no-start";
    const completed: Array<{ toolName: string; result?: unknown; args?: Record<string, unknown> }> = [];

    renderHook(
      () =>
        useChatSync(sessionKey, {
          agentId: "test",
          onToolComplete: (info) => {
            completed.push({ toolName: info.toolName, result: info.result, args: info.args });
          },
        }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-resumed",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      // NOTE: no tool "start" event for preview_url -- only the result.
      gateway.emit("agent", {
        sessionKey,
        runId: "run-resumed",
        stream: "tool",
        data: {
          phase: "result",
          name: "preview_url",
          toolCallId: "preview-1",
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  action: "preview_url",
                  url: "https://example.test/__files__/abc/",
                  embeddable: true,
                }),
              },
            ],
          },
        },
      });
    });

    await waitFor(() => {
      expect(completed.some((c) => c.toolName === "preview_url")).toBe(true);
    });
    const event = completed.find((c) => c.toolName === "preview_url");
    // The url is recoverable from the result even though args is absent.
    const text = (event?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text;
    expect(text).toContain("https://example.test/__files__/abc/");
  });

  it("propagates isError from the tool result event to onToolComplete", async () => {
    // Regression: the runtime emits `isError` on the result event (never
    // `error`), so reading `p.data.error` made every errored tool look like a
    // success and the preview's `if (info.isError) return` guard never tripped.
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:session-tool-error";
    const completed: Array<{ toolName: string; isError?: boolean }> = [];

    renderHook(
      () =>
        useChatSync(sessionKey, {
          agentId: "test",
          onToolComplete: (info) => completed.push({ toolName: info.toolName, isError: info.isError }),
        }),
      { wrapper: createWrapper(gateway) },
    );

    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-err", stream: "lifecycle", data: { phase: "start" } });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-err",
        stream: "tool",
        data: { phase: "start", name: "preview_url", toolCallId: "pv-1" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-err",
        stream: "tool",
        data: {
          phase: "result",
          name: "preview_url",
          toolCallId: "pv-1",
          isError: true,
          result: { content: [{ type: "text", text: "boom" }] },
        },
      });
    });

    await waitFor(() => {
      expect(completed.some((c) => c.toolName === "preview_url")).toBe(true);
    });
    expect(completed.find((c) => c.toolName === "preview_url")?.isError).toBe(true);
  });

  // #119: a message queued in one chat must never be delivered to another chat
  // the user switches to. PendingSend now carries its ORIGIN sessionKey; every
  // flush path sends to that key or re-homes the item to its origin's stored
  // queue, and the persist effect never writes one session's queue under
  // another session's storage key.
  describe("queued sends stay bound to their origin chat (#119)", () => {
    const storageKeyFor = (sessionKey: string) => `player-one:chat-queue:${sessionKey}`;

    it("does not deliver a queued message to a different chat after switching, and flushes it on return to the origin", async () => {
      const gateway = new MockGatewayClient();
      const chatA = "agent:test:aa:origin-chat-a";
      const chatB = "agent:test:aa:other-chat-b";
      seedPausedQueue(chatA, [{ id: "origin-row", text: "bound to chat A" }]);

      const { result, rerender } = renderHook(
        ({ sessionKey }: { sessionKey: string }) => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway), initialProps: { sessionKey: chatA } },
      );

      // Chat A restores a deliberately parked row.
      expect(result.current.queuedCount).toBe(1);

      // Switch to chat B (same hook instance -- the mid-send chat-switch shape).
      rerender({ sessionKey: chatB });

      // Give any (buggy) flush a chance to fire.
      await new Promise((resolve) => setTimeout(resolve, 50));

      // The queued message must not have been sent anywhere -- and in
      // particular never with chat B's session key.
      const agentCalls = gateway.request.mock.calls.filter(([method]) => method === "agent");
      expect(
        agentCalls.some(([, params]) =>
          (params as { message?: string }).message?.includes("bound to chat A"),
        ),
      ).toBe(false);

      // Storage stays partitioned: the message is durable under chat A's key
      // and must never appear under chat B's (the poisoned-persist regression).
      expect(window.localStorage.getItem(storageKeyFor(chatA)) ?? "").toContain("bound to chat A");
      expect(window.localStorage.getItem(storageKeyFor(chatB)) ?? "").not.toContain("bound to chat A");

      // Return to chat A: the queue restores (still paused) and flushes on
      // resume -- to chat A.
      rerender({ sessionKey: chatA });
      await waitFor(() => {
        expect(result.current.queuedCount).toBe(1);
      });
      act(() => {
        result.current.resumeQueue();
      });

      await waitFor(() => {
        expect(gateway.request).toHaveBeenCalledWith(
          "agent",
          expect.objectContaining({
            sessionKey: chatA,
            message: expect.stringContaining("bound to chat A"),
          }),
        );
      });

      // And never to chat B.
      const deliveries = gateway.request.mock.calls.filter(
        ([method, params]) =>
          method === "agent" &&
          (params as { message?: string }).message?.includes("bound to chat A"),
      );
      expect(deliveries).toHaveLength(1);
      expect((deliveries[0]![1] as { sessionKey?: string }).sessionKey).toBe(chatA);
    });

    it("keeps a message queued behind a running turn bound to its origin across a switch", async () => {
      const gateway = new MockGatewayClient();
      const chatA = "agent:test:aa:running-chat-a";
      const chatB = "agent:test:aa:ready-chat-b";

      const { result, rerender } = renderHook(
        ({ sessionKey }: { sessionKey: string }) => useChatSync(sessionKey, { agentId: "test" }),
        { wrapper: createWrapper(gateway), initialProps: { sessionKey: chatA } },
      );

      // Chat A has a live run, so the send queues behind it.
      act(() => {
        gateway.emit("sessions.changed", { sessionKey: chatA, phase: "start", runId: "run-a" });
      });
      expect(result.current.isRunning).toBe(true);
      await act(async () => {
        await result.current.sendMessage("queued behind run in A");
      });
      expect(result.current.queuedCount).toBe(1);

      // Switch to idle chat B; the queue pump becomes unblocked there. The
      // queued message must not follow.
      rerender({ sessionKey: chatB });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(
        gateway.request.mock.calls.some(
          ([method, params]) =>
            method === "agent" &&
            (params as { message?: string }).message?.includes("queued behind run in A"),
        ),
      ).toBe(false);
      expect(window.localStorage.getItem(storageKeyFor(chatB)) ?? "").not.toContain(
        "queued behind run in A",
      );
      expect(window.localStorage.getItem(storageKeyFor(chatA)) ?? "").toContain(
        "queued behind run in A",
      );
    });

    it("never writes one chat's queue under another chat's storage key, even transiently", async () => {
      // The production leak's first hop: on the chat-switch render the persist
      // effect used to run with the PREVIOUS chat's pendingSends state and
      // write them under the NEW chat's storage key. The poisoned entry was
      // cleaned up a render later in the happy path, but a remount landing in
      // that window (the frozen-runtime-key release) restored and pumped it
      // into the wrong chat. Spy on setItem to catch the transient write that
      // a final-state assertion cannot see.
      const gateway = new MockGatewayClient();
      const chatA = "agent:test:aa:persist-chat-a";
      const chatB = "agent:test:aa:persist-chat-b";
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

      try {
        const { result, rerender } = renderHook(
          ({ sessionKey }: { sessionKey: string }) => useChatSync(sessionKey, { agentId: "test" }),
          { wrapper: createWrapper(gateway), initialProps: { sessionKey: chatA } },
        );

        act(() => {
          gateway.emit("sessions.changed", { sessionKey: chatA, phase: "start", runId: "run-a" });
        });
        await act(async () => {
          await result.current.sendMessage("private to A");
        });
        expect(result.current.queuedCount).toBe(1);

        rerender({ sessionKey: chatB });
        await new Promise((resolve) => setTimeout(resolve, 20));

        const poisonedWrites = setItemSpy.mock.calls.filter(
          ([key, value]) => key === storageKeyFor(chatB) && String(value).includes("private to A"),
        );
        expect(poisonedWrites).toHaveLength(0);
      } finally {
        setItemSpy.mockRestore();
      }
    });
  });
});

describe("useChatSync progress overlay", () => {
  it("carries the runtime's thinking stream into the overlay as a thinking block", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:thinking-stream";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-think",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-think",
        stream: "thinking",
        data: { text: "The user wants dates first. I should check the calendar.", delta: "" },
      });
    });

    await waitFor(() => {
      const overlay = result.current.messages.at(-1);
      expect(JSON.stringify(overlay)).toContain('"thinking":"The user wants dates first. I should check the calendar."');
    });
  });

  it("stands in the tools_load projection for a stripped result so the tools are named live", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:tools-loaded-projection";
    const { result } = renderHook(
      () => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "lifecycle",
        data: { phase: "start" },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "tool",
        seq: 2,
        data: { phase: "start", name: "tools_load", toolCallId: "load-1", args: { toolsets: ["job-admin"] } },
      });
      gateway.emit("agent", {
        sessionKey,
        runId: "run-load",
        stream: "tool",
        seq: 3,
        data: {
          phase: "result",
          name: "tools_load",
          toolCallId: "load-1",
          isError: false,
          toolsLoaded: { loaded: ["job_create", "job_list"], toolsets: ["job-admin"] },
        },
      });
    });

    await waitFor(() => {
      const overlay = JSON.stringify(result.current.messages.at(-1));
      expect(overlay).toContain("job_create");
      expect(overlay).toContain('\\"status\\":\\"ok\\"');
    });
  });
});

describe("stuck reply notice (#778)", () => {
  // The runtime tells a chat when its turn has made no progress for its stuck
  // threshold. The chat shows a quiet line pointing at Stop, takes it down the
  // moment the turn moves again, and never stops the turn itself.
  function runningActivity(sessionKey: string, stuck: boolean) {
    return {
      sessionKey,
      state: "running",
      active: true,
      compacting: false,
      awaitingUser: false,
      source: "active_run",
      activeRunId: "run-stuck",
      updatedAt: Date.now(),
      ...(stuck ? { stuck: { noticeAt: Date.now(), lastProgressAt: Date.now() - 300_000 } } : {}),
    };
  }

  it("shows the runtime's notice on a running turn and drops it at the turn's next event", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:stuck-reply";
    gateway.historyPayload = {
      messages: [],
      status: "running",
      activeRunId: "run-stuck",
      sessionActivity: runningActivity(sessionKey, true),
    };
    const { result } = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), {
      wrapper: createWrapper(gateway),
    });

    await waitFor(() => expect(result.current.replyStuck).toBe(true));
    expect(result.current.isRunning).toBe(true);

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-stuck",
        stream: "assistant",
        data: { text: "Back again", delta: "Back again" },
      });
    });

    expect(result.current.replyStuck).toBe(false);
    // Nothing was stopped: the run carries on.
    expect(result.current.isRunning).toBe(true);
    expect(gateway.request.mock.calls.some(([method]) => method === "chat.abort")).toBe(false);
  });

  it("keeps the notice when a later turn queued behind the stuck one says it is waiting", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:stuck-reply-queued";
    gateway.historyPayload = {
      messages: [],
      status: "running",
      activeRunId: "run-stuck",
      sessionActivity: runningActivity(sessionKey, true),
    };
    const { result } = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), {
      wrapper: createWrapper(gateway),
    });

    await waitFor(() => expect(result.current.replyStuck).toBe(true));

    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-sent-again",
        stream: "lifecycle",
        data: { phase: "queued", lane: `session:${sessionKey}`, queuedAhead: 0, activeCount: 1 },
      });
    });

    // Waiting behind the stuck turn is no progress of that turn's.
    expect(result.current.replyStuck).toBe(true);
  });

  it("reads the notice as soon as the runtime says a reply is stuck, and takes it down when it clears", async () => {
    vi.useFakeTimers();
    try {
      const gateway = new MockGatewayClient();
      const sessionKey = "agent:test:aa:stuck-reply-event";
      gateway.historyPayload = {
        messages: [],
        status: "running",
        activeRunId: "run-stuck",
        sessionActivity: runningActivity(sessionKey, false),
      };
      const { result } = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), {
        wrapper: createWrapper(gateway),
      });
      // Past the quiet-run watchdog's first probe (it asks at six seconds of
      // silence, then not again for fifteen), so what follows is the event's.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_000);
      });
      expect(result.current.isRunning).toBe(true);
      expect(result.current.replyStuck).toBe(false);

      gateway.historyPayload = { ...gateway.historyPayload, sessionActivity: runningActivity(sessionKey, true) };
      gateway.orchestrationEvents.push({ type: "chat.reply.stuck", entityId: sessionKey });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(result.current.replyStuck).toBe(true);

      gateway.historyPayload = { ...gateway.historyPayload, sessionActivity: runningActivity(sessionKey, false) };
      gateway.orchestrationEvents.push({
        type: "chat.reply.stuck.cleared",
        entityId: sessionKey,
        payload: { reason: "progress" },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(result.current.replyStuck).toBe(false);
      expect(result.current.isRunning).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes with the run, even when no event of the run arrives", async () => {
    vi.useFakeTimers();
    try {
      const gateway = new MockGatewayClient();
      const sessionKey = "agent:test:aa:stuck-reply-end";
      gateway.historyPayload = {
        messages: [],
        status: "running",
        activeRunId: "run-stuck",
        sessionActivity: runningActivity(sessionKey, true),
      };
      const { result } = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), {
        wrapper: createWrapper(gateway),
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(result.current.replyStuck).toBe(true);

      // Stopped elsewhere (another tab, a restart): the quiet-run probe finds
      // the run gone, and the notice goes with it.
      gateway.historyPayload = { messages: [], status: "stopped", activeRunId: null };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });

      expect(result.current.isRunning).toBe(false);
      expect(result.current.replyStuck).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * The chat's model and effort settings reach the composer's picker between
 * full syncs (private-repo/1p/plans/ui-shell/ B57). A full sync reads them, but it runs only
 * on open, reset or a delta failure; these pin the live paths.
 */
describe("useChatSync keeps the chat's model settings live", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  async function openChat(sessionKey: string, gateway: MockGatewayClient) {
    const hook = renderHook(() => useChatSync(sessionKey, { agentId: "test" }), {
      wrapper: createWrapper(gateway),
    });
    await waitFor(() => expect(hook.result.current.isLoadingHistory).toBe(false));
    return hook;
  }

  it("reads back the pin Auto writes before the first turn runs (sessions.changed auto-model)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:started-on-auto";
    const { result } = await openChat(sessionKey, gateway);
    expect(result.current.modelOverride).toBeNull();

    // Auto pins the model in the run path; the runtime announces it at once.
    gateway.historyPayload = {
      ...gateway.historyPayload,
      providerOverride: "player-one-fixture-api",
      modelOverride: "api-flagship",
      modelInitiatedBy: "auto",
    };
    act(() => {
      gateway.emit("sessions.changed", { sessionKey, reason: "auto-model" });
    });
    await waitFor(() => expect(result.current.modelOverride).toBe("player-one-fixture-api/api-flagship"));
    expect(result.current.modelInitiatedBy).toBe("auto");
  });

  it("reads back the pin when another tab or the agent switches the model (sessions.changed patch)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:model-switched-elsewhere";
    gateway.historyPayload = { ...gateway.historyPayload, providerOverride: "player-one-fixture-api", modelOverride: "api-flagship" };
    const { result } = await openChat(sessionKey, gateway);
    expect(result.current.modelOverride).toBe("player-one-fixture-api/api-flagship");

    // The agent's `models switch` lands on the server; the broadcast carries
    // the last run model, not the pin, so the hook reads the pin back.
    gateway.historyPayload = {
      ...gateway.historyPayload,
      providerOverride: "player-one-fixture-plan",
      modelOverride: "plan-default",
      thinkingLevel: "high",
      thinkingLevelIsOverride: false,
      thinkingLevelSource: "entry",
      routeThinking: { "player-one-fixture-plan/plan-default": "high" },
    };
    act(() => {
      gateway.emit("sessions.changed", { sessionKey, reason: "patch", effectiveThinkingLevel: "high", thinkingLevelIsOverride: false });
    });
    await waitFor(() => expect(result.current.modelOverride).toBe("player-one-fixture-plan/plan-default"));
    expect(result.current.sessionThinkingLevelSource).toBe("entry");
    expect(result.current.sessionRouteThinking).toEqual({ "player-one-fixture-plan/plan-default": "high" });

    // An un-pin made elsewhere comes back as a clear.
    gateway.historyPayload = { ...gateway.historyPayload, providerOverride: null, modelOverride: null };
    act(() => {
      gateway.emit("sessions.changed", { sessionKey, reason: "patch" });
    });
    await waitFor(() => expect(result.current.modelOverride).toBeNull());
  });

  // A read that could not say what the chat's settings are (its activity read
  // failed, or came back with no snapshot) is not an un-pin: the picker keeps
  // the pin it has and one re-read a moment later corrects it (T-32f9b1376129).
  const PINNED = { providerOverride: "player-one-fixture-api", modelOverride: "api-flagship" };
  const PIN = "player-one-fixture-api/api-flagship";
  const RE_READ_WAIT = { timeout: 4000 };

  async function reloadWithoutSettings(
    gateway: MockGatewayClient,
    sessionKey: string,
    result: { current: ReturnType<typeof useChatSync> },
    how: "fails" | "has no snapshot",
  ) {
    if (how === "fails") gateway.activitySupported = false;
    else gateway.activityAnswersEmpty = true;
    gateway.historyPayload = {
      ...gateway.historyPayload,
      messages: [{ role: "assistant", content: [{ type: "text", text: "After the reload." }], timestamp: 1 }],
    };
    const beforeReset = gateway.request.mock.calls.length;
    act(() => {
      gateway.emit("sessions.changed", { sessionKey, reason: "reset" });
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    expect(gateway.request.mock.calls.slice(beforeReset).some(([method]) => method === "chat.history.page")).toBe(true);
  }

  it.each(["fails", "has no snapshot"] as const)(
    "keeps the pin when a reload's activity read %s, then reads it back once",
    async (how) => {
      const gateway = new MockGatewayClient();
      const sessionKey = `agent:test:aa:reload-activity-${how.replace(/ /g, "-")}`;
      gateway.historyPayload = { ...gateway.historyPayload, ...PINNED };
      const { result } = await openChat(sessionKey, gateway);
      expect(result.current.modelOverride).toBe(PIN);

      await reloadWithoutSettings(gateway, sessionKey, result, how);
      expect(result.current.modelOverride).toBe(PIN);

      // The activity read recovers; the one re-read reaches it and nothing more follows.
      gateway.activitySupported = true;
      gateway.activityAnswersEmpty = false;
      const beforeReRead = gateway.request.mock.calls.length;
      const activityReads = () =>
        gateway.request.mock.calls.slice(beforeReRead).filter(([method]) => method === "chat.activity").length;
      await waitFor(() => expect(activityReads()).toBe(1), RE_READ_WAIT);
      expect(result.current.modelOverride).toBe(PIN);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      });
      expect(activityReads()).toBe(1);
    },
  );

  it("reads the pin back when the open came without its activity snapshot", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    gateway.messagesOpenActivityUnavailable = true;
    const sessionKey = "agent:test:aa:open-without-activity";
    gateway.historyPayload = { ...gateway.historyPayload, ...PINNED };
    const { result } = await openChat(sessionKey, gateway);
    expect(gateway.request.mock.calls.some(([method]) => method === "sessions.messages.open")).toBe(true);

    await waitFor(() => expect(result.current.modelOverride).toBe(PIN), RE_READ_WAIT);
  });

  it("brings a real un-pin made meanwhile with the re-read", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:unpinned-while-unreadable";
    gateway.historyPayload = { ...gateway.historyPayload, ...PINNED };
    const { result } = await openChat(sessionKey, gateway);
    expect(result.current.modelOverride).toBe(PIN);

    // The pin is cleared elsewhere while this tab cannot read the settings.
    gateway.historyPayload = { ...gateway.historyPayload, providerOverride: null, modelOverride: null };
    await reloadWithoutSettings(gateway, sessionKey, result, "fails");
    expect(result.current.modelOverride).toBe(PIN);

    gateway.activitySupported = true;
    await waitFor(() => expect(result.current.modelOverride).toBeNull(), RE_READ_WAIT);
  });

  it("drops the re-read when the chat is switched before it runs", async () => {
    const gateway = new MockGatewayClient();
    const chatA = "agent:test:aa:re-read-then-switch-a";
    const chatB = "agent:test:aa:re-read-then-switch-b";
    gateway.historyPayload = { ...gateway.historyPayload, ...PINNED };
    const { result, rerender } = renderHook(
      ({ sessionKey }: { sessionKey: string }) => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway), initialProps: { sessionKey: chatA } },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    await reloadWithoutSettings(gateway, chatA, result, "fails");
    gateway.activitySupported = true;

    const beforeSwitch = gateway.request.mock.calls.length;
    rerender({ sessionKey: chatB });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    });
    const readsOfA = gateway.request.mock.calls
      .slice(beforeSwitch)
      .filter(([method, params]) => method === "chat.activity" && (params as { sessionKey?: string })?.sessionKey === chatA);
    expect(readsOfA).toHaveLength(0);
  });

  it("keeps the pin when the re-read has no snapshot either", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:re-read-also-empty";
    gateway.historyPayload = { ...gateway.historyPayload, ...PINNED };
    const { result } = await openChat(sessionKey, gateway);
    await reloadWithoutSettings(gateway, sessionKey, result, "has no snapshot");

    const beforeReRead = gateway.request.mock.calls.length;
    await waitFor(
      () => expect(gateway.request.mock.calls.slice(beforeReRead).some(([method]) => method === "chat.activity")).toBe(true),
      RE_READ_WAIT,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(result.current.modelOverride).toBe(PIN);
  });

  it("reads the pin back once after a pending open of a pinned chat", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["sessions.messages.open"], events: [] };
    gateway.messagesOpenSessionPending = true;
    const sessionKey = "agent:test:aa:pending-open-pinned";
    gateway.historyPayload = { ...gateway.historyPayload, ...PINNED };
    const { result } = await openChat(sessionKey, gateway);

    await waitFor(() => expect(result.current.modelOverride).toBe(PIN), RE_READ_WAIT);
  });

  it("does not carry another chat's pin into a chat whose first read has no settings", async () => {
    const gateway = new MockGatewayClient();
    const chatA = "agent:test:aa:carry-a";
    const chatB = "agent:test:aa:carry-b";
    gateway.historyPayload = { ...gateway.historyPayload, ...PINNED };
    const { result, rerender } = renderHook(
      ({ sessionKey }: { sessionKey: string }) => useChatSync(sessionKey, { agentId: "test" }),
      { wrapper: createWrapper(gateway), initialProps: { sessionKey: chatA } },
    );
    await waitFor(() => expect(result.current.modelOverride).toBe(PIN));

    // Chat B has no pin, and its first read cannot say so.
    gateway.activitySupported = false;
    gateway.historyPayload = {
      ...gateway.historyPayload,
      providerOverride: null,
      modelOverride: null,
      messages: [{ role: "assistant", content: [{ type: "text", text: "Chat B." }], timestamp: 1 }],
    };
    rerender({ sessionKey: chatB });
    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    expect(result.current.modelOverride).toBeNull();
  });

  it("drops a re-read that an authoritative reload overtook", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:re-read-overtaken";
    gateway.historyPayload = { ...gateway.historyPayload, ...PINNED };
    const { result } = await openChat(sessionKey, gateway);
    await reloadWithoutSettings(gateway, sessionKey, result, "fails");

    // The re-read goes out and reads the pin, but its answer is held back.
    let release!: () => void;
    gateway.activitySupported = true;
    gateway.activityGateOnce = new Promise<void>((resolve) => { release = resolve; });
    const beforeReRead = gateway.request.mock.calls.length;
    await waitFor(
      () => expect(gateway.request.mock.calls.slice(beforeReRead).some(([method]) => method === "chat.activity")).toBe(true),
      RE_READ_WAIT,
    );

    // Meanwhile the pin is cleared and a reset reload reads that.
    gateway.historyPayload = {
      ...gateway.historyPayload,
      providerOverride: null,
      modelOverride: null,
      messages: [{ role: "assistant", content: [{ type: "text", text: "Fresh." }], timestamp: 2 }],
    };
    act(() => {
      gateway.emit("sessions.changed", { sessionKey, reason: "reset" });
    });
    await waitFor(() => expect(result.current.modelOverride).toBeNull());

    // The stale re-read answers last and must not bring the old pin back.
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(result.current.modelOverride).toBeNull();
  });

  it("cancels a pending re-read when an authoritative read lands first", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:re-read-superseded";
    gateway.historyPayload = { ...gateway.historyPayload, ...PINNED };
    const { result } = await openChat(sessionKey, gateway);
    await reloadWithoutSettings(gateway, sessionKey, result, "fails");

    gateway.activitySupported = true;
    gateway.historyPayload = {
      ...gateway.historyPayload,
      messages: [{ role: "assistant", content: [{ type: "text", text: "Read again." }], timestamp: 3 }],
    };
    const beforeReload = gateway.request.mock.calls.length;
    act(() => {
      gateway.emit("sessions.changed", { sessionKey, reason: "reset" });
    });
    const activityReads = () =>
      gateway.request.mock.calls.slice(beforeReload).filter(([method]) => method === "chat.activity").length;
    await waitFor(() => expect(activityReads()).toBeGreaterThanOrEqual(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    });
    // The reload's own read only: the pending re-read was cancelled.
    expect(activityReads()).toBe(1);
    expect(result.current.modelOverride).toBe(PIN);
  });

  it("lets a settings read sent after a history read win over it", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:history-read-then-patch";
    gateway.historyPayload = { ...gateway.historyPayload, ...PINNED };
    const { result } = await openChat(sessionKey, gateway);
    expect(result.current.modelOverride).toBe(PIN);
    const activityRequests = () => gateway.request.mock.calls.filter(([method]) => method === "chat.activity").length;

    // A history read goes out and reads the pin as it is now; its answer is held back.
    let releaseHistory!: () => void;
    gateway.activityGateOnce = new Promise<void>((resolve) => { releaseHistory = resolve; });
    const beforeHistory = activityRequests();
    act(() => {
      gateway.emit("sessions.changed", { sessionKey, reason: "reset" });
    });
    await waitFor(() => expect(activityRequests()).toBe(beforeHistory + 1));

    // Another tab pins another model; the settings read that follows is held back too.
    gateway.historyPayload = { ...gateway.historyPayload, providerOverride: "player-one-fixture-plan", modelOverride: "plan-default" };
    let releaseSettings!: () => void;
    gateway.activityGateOnce = new Promise<void>((resolve) => { releaseSettings = resolve; });
    act(() => {
      gateway.emit("sessions.changed", { sessionKey, reason: "patch" });
    });
    await waitFor(() => expect(activityRequests()).toBe(beforeHistory + 2));

    // The older history read lands first, then the newer settings read: the newer pin wins.
    await act(async () => {
      releaseHistory();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await act(async () => {
      releaseSettings();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(result.current.modelOverride).toBe("player-one-fixture-plan/plan-default");
  });

  it("keeps Auto's pin when a history read sent after its read-back applies nothing", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:auto-pin-then-stale-history";
    const { result } = await openChat(sessionKey, gateway);
    expect(result.current.modelOverride).toBeNull();
    const activityRequests = () => gateway.request.mock.calls.filter(([method]) => method === "chat.activity").length;

    // Auto pins the model; the read-back goes out and its answer is held back.
    gateway.historyPayload = { ...gateway.historyPayload, ...PINNED, modelInitiatedBy: "auto" };
    let releaseReadBack!: () => void;
    gateway.activityGateOnce = new Promise<void>((resolve) => { releaseReadBack = resolve; });
    const beforeReadBack = activityRequests();
    act(() => {
      gateway.emit("sessions.changed", { sessionKey, reason: "auto-model" });
    });
    await waitFor(() => expect(activityRequests()).toBe(beforeReadBack + 1));

    // A history read goes out after it, and the run starts while it is out, so it applies no settings.
    let releaseHistory!: () => void;
    gateway.historyPageGate = new Promise<void>((resolve) => { releaseHistory = resolve; });
    const beforeHistory = gateway.request.mock.calls.length;
    act(() => {
      gateway.emit("sessions.changed", { sessionKey, reason: "reset" });
    });
    await waitFor(() =>
      expect(gateway.request.mock.calls.slice(beforeHistory).some(([method]) => method === "chat.history.page")).toBe(true),
    );
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "auto-run", stream: "lifecycle", data: { phase: "start" } });
    });
    await act(async () => {
      gateway.historyPageGate = null;
      releaseHistory();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // The read-back answers last: nothing newer applied, so Auto's pin shows.
    await act(async () => {
      releaseReadBack();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(result.current.modelOverride).toBe(PIN);
  });

  it("keeps Auto's pin when a history read that cannot say the settings lands before its read-back", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:auto-pin-then-placeholder-history";
    // The chat's first read cannot say its settings, so none are settled yet.
    gateway.activitySupported = false;
    gateway.historyPayload = { ...gateway.historyPayload, messages: [] };
    const { result } = await openChat(sessionKey, gateway);
    expect(result.current.modelOverride).toBeNull();
    const activityRequests = () => gateway.request.mock.calls.filter(([method]) => method === "chat.activity").length;

    // Auto pins the model; the read-back goes out and its answer is held back.
    gateway.activitySupported = true;
    gateway.historyPayload = { ...gateway.historyPayload, ...PINNED, modelInitiatedBy: "auto" };
    let releaseReadBack!: () => void;
    gateway.activityGateOnce = new Promise<void>((resolve) => { releaseReadBack = resolve; });
    const beforeReadBack = activityRequests();
    act(() => {
      gateway.emit("sessions.changed", { sessionKey, reason: "auto-model" });
    });
    await waitFor(() => expect(activityRequests()).toBe(beforeReadBack + 1));

    // A history read goes out after it and lands first, again without settings.
    await reloadWithoutSettings(gateway, sessionKey, result, "fails");
    expect(result.current.modelOverride).toBeNull();

    // The read-back answers last: only a placeholder applied since, so Auto's pin shows.
    await act(async () => {
      releaseReadBack();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(result.current.modelOverride).toBe(PIN);
  });

  it("re-reads an inherited level when a route or an effort default changes (model-choice revision)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:effort-default-moved";
    gateway.historyPayload = { ...gateway.historyPayload, thinkingLevel: "medium", thinkingLevelIsOverride: false, thinkingLevelSource: "global" };
    const { result } = await openChat(sessionKey, gateway);
    expect(result.current.sessionThinkingLevel).toBe("medium");

    gateway.historyPayload = { ...gateway.historyPayload, thinkingLevel: "max", thinkingLevelSource: "model" };
    act(() => markModelCatalogChanged());
    await waitFor(() => expect(result.current.sessionThinkingLevel).toBe("max"));
    expect(result.current.sessionThinkingLevelSource).toBe("model");
  });

  it("shows a fallback when it starts and drops it when the selected model answers again", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:fallback-start-end";
    const { result } = await openChat(sessionKey, gateway);

    // Frames count only for the run the chat follows, so each run starts.
    const start = (runId: string) =>
      act(() => {
        gateway.emit("agent", { sessionKey, runId, stream: "lifecycle", data: { phase: "start" } });
      });
    start("run-fallback");
    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-fallback",
        stream: "lifecycle",
        data: {
          phase: "fallback",
          selectedProvider: "player-one-fixture-api",
          selectedModel: "api-flagship",
          activeProvider: "player-one-fixture-plan",
          activeModel: "plan-default",
          promoted: false,
          reasonSummary: "rate limited",
        },
      });
    });
    expect(result.current.sessionModelFallback).toEqual({
      selected: "player-one-fixture-api/api-flagship",
      active: "player-one-fixture-plan/plan-default",
      reason: "rate limited",
    });

    // The run that fell back ends: the notice stays.
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-fallback", stream: "lifecycle", data: { phase: "end" } });
    });
    expect(result.current.sessionModelFallback).not.toBeNull();

    // The channel runner says so outright.
    start("run-recovered");
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-recovered", stream: "lifecycle", data: { phase: "fallback_cleared" } });
    });
    expect(result.current.sessionModelFallback).toBeNull();
  });

  it("drops the fallback when a later run ends without one (the web chat sends no clear)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:fallback-quiet-recovery";
    const { result } = await openChat(sessionKey, gateway);
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-a", stream: "lifecycle", data: { phase: "start" } });
    });
    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-a",
        stream: "lifecycle",
        data: {
          phase: "fallback",
          selectedProvider: "player-one-fixture-api",
          selectedModel: "api-flagship",
          activeProvider: "player-one-fixture-plan",
          activeModel: "plan-default",
          promoted: false,
        },
      });
    });
    expect(result.current.sessionModelFallback).not.toBeNull();
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-a", stream: "lifecycle", data: { phase: "end" } });
    });
    expect(result.current.sessionModelFallback).not.toBeNull();

    // The next run answers on the selected model and ends with no frame.
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-b", stream: "lifecycle", data: { phase: "start" } });
    });
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-b", stream: "lifecycle", data: { phase: "end" } });
    });
    await waitFor(() => expect(result.current.sessionModelFallback).toBeNull());
  });

  it("keeps a live fallback the web chat never stored through a model-choice revision", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:fallback-through-revision";
    const { result } = await openChat(sessionKey, gateway);
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-a", stream: "lifecycle", data: { phase: "start" } });
    });
    act(() => {
      gateway.emit("agent", {
        sessionKey,
        runId: "run-a",
        stream: "lifecycle",
        data: {
          phase: "fallback",
          selectedProvider: "player-one-fixture-api",
          selectedModel: "api-flagship",
          activeProvider: "player-one-fixture-plan",
          activeModel: "plan-default",
          promoted: false,
          reasonSummary: "rate limited",
        },
      });
    });
    const notice = {
      selected: "player-one-fixture-api/api-flagship",
      active: "player-one-fixture-plan/plan-default",
      reason: "rate limited",
    };
    expect(result.current.sessionModelFallback).toEqual(notice);

    // A config edit or a cooldown ending re-reads the settings; the web
    // chat's snapshot carries no notice, but runs still land on the fallback.
    gateway.historyPayload = { ...gateway.historyPayload, thinkingLevel: "max", modelFallback: null };
    act(() => markModelCatalogChanged());
    await waitFor(() => expect(result.current.sessionThinkingLevel).toBe("max"));
    expect(result.current.sessionModelFallback).toEqual(notice);

    // A snapshot that names another notice replaces it.
    const other = { selected: "player-one-fixture-api/api-flagship", active: "player-one-fixture-api/api-mini", reason: "cooling" };
    gateway.historyPayload = { ...gateway.historyPayload, thinkingLevel: "high", modelFallback: other };
    act(() => markModelCatalogChanged());
    await waitFor(() => expect(result.current.sessionModelFallback).toEqual(other));
  });

  it("keeps a fallback the session still holds when a later run ends (the channel runner reports only transitions)", async () => {
    const gateway = new MockGatewayClient();
    const sessionKey = "agent:test:aa:fallback-persisted";
    const notice = { selected: "player-one-fixture-api/api-flagship", active: "player-one-fixture-plan/plan-default", reason: "cooling" };
    gateway.historyPayload = { ...gateway.historyPayload, modelFallback: notice };
    const { result } = await openChat(sessionKey, gateway);
    expect(result.current.sessionModelFallback).toEqual(notice);

    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-c", stream: "lifecycle", data: { phase: "start" } });
    });
    act(() => {
      gateway.emit("agent", { sessionKey, runId: "run-c", stream: "lifecycle", data: { phase: "end" } });
    });
    await waitFor(() =>
      expect(gateway.request.mock.calls.filter(([method]) => method === "chat.activity").length).toBeGreaterThan(0),
    );
    expect(result.current.sessionModelFallback).toEqual(notice);
  });
});

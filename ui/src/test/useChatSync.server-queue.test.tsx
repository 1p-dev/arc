/** @vitest-environment jsdom */

import "fake-indexeddb/auto";
import { type ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { GatewayRequestError } from "@/gateway/requestError";
import { useChatSync } from "@/hooks/useChatSync";
import * as chatAttachmentStore from "@/lib/chat-attachment-store";
import { SendPreAcceptError } from "@/lib/server-composer-queue";
import { getVoiceMediaStore } from "@/lib/voice-media-store";

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    error: mocks.toastError,
    success: mocks.toastSuccess,
  },
}));

interface MockServerQueueItem {
  deliveryId: string;
  idempotencyKey: string;
  kind: "message" | "session-settings";
  state:
    | "queued"
    | "preprocessing"
    | "delivering"
    | "steered"
    | "next_turn"
    | "read"
    | "paused"
    | "failed"
    | "applying";
  text?: string;
  displayText?: string;
  attachments?: unknown[];
  patch?: Record<string, unknown>;
  processingKind?: "audio";
  steerRejectReason?: string;
  ownTurn?: true;
  ownTurnStarted?: true;
  waitReason?: "other_chat" | "after_reply";
  deliveryIssue?: string;
  attachmentAtFault?: true;
  cancellable: boolean;
  editable: boolean;
  agentRead: boolean;
  createdAt: number;
  updatedAt: number;
}

interface MockQueueSnapshot {
  sessionKey: string;
  paused: boolean;
  pauseReason: "user" | "error" | null;
  revision: number;
  cliWaitReason?: "other_chat" | "after_reply";
  items: MockServerQueueItem[];
}

function makeMessageItem(
  overrides: Partial<MockServerQueueItem> & { idempotencyKey: string; text: string },
): MockServerQueueItem {
  const now = 1_700_000_000_000;
  return {
    deliveryId: `del-${overrides.idempotencyKey}`,
    kind: "message",
    state: "queued",
    cancellable: true,
    editable: true,
    agentRead: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeSettingsItem(
  overrides: Partial<MockServerQueueItem> & { idempotencyKey: string; patch: Record<string, unknown> },
): MockServerQueueItem {
  const now = 1_700_000_000_000;
  return {
    deliveryId: `del-${overrides.idempotencyKey}`,
    kind: "session-settings",
    state: "queued",
    cancellable: true,
    editable: false,
    agentRead: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

class ServerQueueMockGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://server-queue-gateway";
  snapshot: { bootedAtMs?: number } | null = { bootedAtMs: 1_000 };
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = {
    methods: ["sessions.messages.open"],
    events: ["chat.queue", "session.message"],
  };

  historyMessages: Record<string, unknown>[] = [];
  activityStatus: string | null = null;
  activeRunId: string | null = null;
  composerQueue: MockQueueSnapshot = {
    sessionKey: "agent:main:server-queue",
    paused: false,
    pauseReason: null,
    revision: 0,
    items: [],
  };

  requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  handlers = new Map<
    string,
    (params: Record<string, unknown>) => Promise<{ ok: boolean; payload?: unknown; error?: unknown }>
  >();

  private eventSubs = new Map<string, Set<(payload: unknown) => void>>();
  private statusSubs = new Set<(status: string, error?: string) => void>();

  on(event: string, cb: (payload: unknown) => void) {
    let set = this.eventSubs.get(event);
    if (!set) {
      set = new Set();
      this.eventSubs.set(event, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  }

  onStatus(cb: (status: string, error?: string) => void) {
    this.statusSubs.add(cb);
    return () => {
      this.statusSubs.delete(cb);
    };
  }

  emit(event: string, payload: unknown) {
    for (const cb of this.eventSubs.get(event) ?? []) {
      cb(payload);
    }
  }

  emitStatus(status: string) {
    this.status = status;
    for (const cb of this.statusSubs) {
      cb(status);
    }
  }

  async request(method: string, params: Record<string, unknown> = {}) {
    this.requests.push({ method, params });
    const custom = this.handlers.get(method);
    if (custom) return custom(params);

    const sessionKey = typeof params.sessionKey === "string"
      ? params.sessionKey
      : typeof params.key === "string"
        ? params.key
        : this.composerQueue.sessionKey;

    if (method === "sessions.messages.open") {
      const latestSeq = this.historyMessages.length;
      const page = {
        sessionId: `session:${sessionKey}`,
        messages: this.historyMessages,
        hasMore: false,
        oldestSeq: latestSeq > 0 ? 1 : null,
        latestSeq,
        totalCount: latestSeq,
        lineage: `lineage:${sessionKey}`,
        throughSeq: latestSeq,
        rev: `rev:${latestSeq}`,
        resetRequired: false,
      };
      return {
        ok: true,
        payload: {
          subscribed: true,
          history: page,
          watermark: page,
          activity: {
            status: this.activityStatus,
            activeRunId: this.activeRunId,
            queuedRunPending: false,
            sessionActivity: {
              state: this.activityStatus === "running" ? "running" : "idle",
              active: this.activityStatus === "running",
              activeRunId: this.activeRunId,
            },
          },
          composerQueue: { ...this.composerQueue, sessionKey },
        },
      };
    }

    if (method === "sessions.messages.subscribe") {
      return { ok: true, payload: { subscribed: true } };
    }

    if (method === "chat.history.page") {
      const latestSeq = this.historyMessages.length;
      const after = typeof params.after === "number" ? params.after : null;
      const rows = after == null
        ? this.historyMessages
        : this.historyMessages.filter((msg, idx) => {
            const seq = (msg.__playerOne as { seq?: number } | undefined)?.seq ?? idx + 1;
            return seq > after;
          });
      return {
        ok: true,
        payload: {
          sessionId: `session:${sessionKey}`,
          messages: rows,
          hasMore: false,
          oldestSeq: rows.length > 0 ? 1 : null,
          latestSeq,
          totalCount: latestSeq,
          lineage: `lineage:${sessionKey}`,
          throughSeq: latestSeq,
          rev: `rev:${latestSeq}`,
          resetRequired: false,
        },
      };
    }

    if (method === "chat.activity") {
      return {
        ok: true,
        payload: {
          status: this.activityStatus,
          activeRunId: this.activeRunId,
          queuedRunPending: false,
          sessionActivity: {
            state: this.activityStatus === "running" ? "running" : "idle",
            active: this.activityStatus === "running",
            activeRunId: this.activeRunId,
          },
        },
      };
    }

    if (method === "chat.queue.list") {
      return { ok: true, payload: { ...this.composerQueue, sessionKey } };
    }

    if (method === "chat.queue.enqueue") {
      const kind = params.kind === "session-settings" ? "session-settings" : "message";
      const id = String(params.idempotencyKey ?? "idem-1");
      const item: MockServerQueueItem = kind === "session-settings"
        ? makeSettingsItem({
            idempotencyKey: id,
            patch: (params.patch as Record<string, unknown>) ?? {},
          })
        : makeMessageItem({
            idempotencyKey: id,
            text: String(params.text ?? ""),
            displayText: typeof params.displayText === "string" ? params.displayText : undefined,
          });
      this.composerQueue = {
        ...this.composerQueue,
        sessionKey,
        paused: false,
        pauseReason: null,
        revision: this.composerQueue.revision + 1,
        items: [...this.composerQueue.items, item],
      };
      return { ok: true, payload: { ok: true, item, queue: this.composerQueue } };
    }

    if (method === "chat.queue.edit") {
      const id = String(params.idempotencyKey ?? "");
      const text = String(params.text ?? "");
      const nextItems = this.composerQueue.items.map((item) =>
        item.idempotencyKey === id ? { ...item, text, displayText: text } : item,
      );
      this.composerQueue = {
        ...this.composerQueue,
        revision: this.composerQueue.revision + 1,
        items: nextItems,
      };
      const item = nextItems.find((candidate) => candidate.idempotencyKey === id);
      return { ok: true, payload: { ok: true, item, queue: this.composerQueue } };
    }

    if (method === "chat.queue.remove") {
      const id = String(params.idempotencyKey ?? "");
      const target = this.composerQueue.items.find((item) => item.idempotencyKey === id);
      this.composerQueue = {
        ...this.composerQueue,
        revision: this.composerQueue.revision + 1,
        items: this.composerQueue.items.filter((item) => item.idempotencyKey !== id),
      };
      return {
        ok: true,
        payload: {
          cancelled: true,
          removedKind: target?.kind,
          removedPatch: target?.patch,
          queue: this.composerQueue,
        },
      };
    }

    if (method === "chat.queue.clear") {
      const before = this.composerQueue.items.length;
      const kept = this.composerQueue.items.filter(
        (item) => item.kind === "session-settings" || !item.editable,
      );
      this.composerQueue = {
        ...this.composerQueue,
        revision: this.composerQueue.revision + 1,
        items: kept,
      };
      return { ok: true, payload: { removedCount: before - kept.length, queue: this.composerQueue } };
    }

    if (method === "chat.queue.pause") {
      this.composerQueue = {
        ...this.composerQueue,
        paused: true,
        pauseReason: "user",
        revision: this.composerQueue.revision + 1,
      };
      return { ok: true, payload: { ok: true, queue: this.composerQueue } };
    }

    if (method === "chat.queue.resume") {
      const retryId = typeof params.idempotencyKey === "string" ? params.idempotencyKey : undefined;
      if (retryId) {
        this.composerQueue = {
          ...this.composerQueue,
          revision: this.composerQueue.revision + 1,
          items: this.composerQueue.items.map((item) =>
            item.idempotencyKey === retryId && item.state === "failed"
              ? { ...item, state: "queued", deliveryIssue: undefined, attachmentAtFault: undefined }
              : item,
          ),
        };
        return { ok: true, payload: { ok: true, queue: this.composerQueue } };
      }
      this.composerQueue = {
        ...this.composerQueue,
        paused: false,
        pauseReason: null,
        revision: this.composerQueue.revision + 1,
        items: this.composerQueue.items.map((item) =>
          item.state === "paused" || item.state === "failed"
            ? { ...item, state: "queued", deliveryIssue: undefined, attachmentAtFault: undefined }
            : item,
        ),
      };
      return { ok: true, payload: { ok: true, queue: this.composerQueue } };
    }

    if (method === "chat.queue.reorder") {
      const orderedIds = Array.isArray(params.orderedIds) ? params.orderedIds.map(String) : [];
      const byId = new Map(this.composerQueue.items.map((item) => [item.idempotencyKey, item]));
      const reordered = orderedIds
        .map((id) => byId.get(id))
        .filter((item): item is MockServerQueueItem => Boolean(item));
      const reorderedSet = new Set(orderedIds);
      const others = this.composerQueue.items.filter((item) => !reorderedSet.has(item.idempotencyKey));
      this.composerQueue = {
        ...this.composerQueue,
        revision: this.composerQueue.revision + 1,
        items: [...others, ...reordered],
      };
      return { ok: true, payload: { ok: true, queue: this.composerQueue } };
    }

    if (method === "chat.abort") {
      this.activityStatus = null;
      this.activeRunId = null;
      return { ok: true, payload: { ok: true } };
    }

    if (method === "agent") {
      return { ok: true, payload: { runId: String(params.idempotencyKey ?? "run-1") } };
    }

    return { ok: true, payload: {} };
  }
}

function createWrapper(gw: ServerQueueMockGateway) {
  return ({ children }: { children: ReactNode }) => (
    <GatewayContext.Provider value={gw as never}>{children}</GatewayContext.Provider>
  );
}

describe("useChatSync server-held composer queue (T-1214)", () => {
  const SESSION = "agent:main:server-queue";

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it("enqueues straight to chat.queue.enqueue when busy and writes nothing to player-one:chat-queue localStorage", async () => {
    const gw = new ServerQueueMockGateway();
    gw.activityStatus = "running";
    gw.activeRunId = "run-active-1";

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });

    await waitFor(() => expect(result.current.isRunning).toBe(true));

    await act(async () => {
      await result.current.sendMessage("Follow up while busy");
    });

    const enqueueCalls = gw.requests.filter((r) => r.method === "chat.queue.enqueue");
    expect(enqueueCalls).toHaveLength(1);
    expect(enqueueCalls[0]!.params).toMatchObject({
      sessionKey: SESSION,
      kind: "message",
      text: "Follow up while busy",
    });
    expect(gw.requests.some((r) => r.method === "chat.send")).toBe(false);
    expect(result.current.queuedMessages).toHaveLength(1);
    expect(result.current.queuedMessages[0]).toMatchObject({ kind: "message" });
    expect(window.localStorage.getItem(`player-one:chat-queue:${SESSION}`)).toBeNull();
  });

  it("sends a card's answer straight on when nothing runs and the paused queue is empty", async () => {
    const gw = new ServerQueueMockGateway();
    gw.composerQueue = { ...gw.composerQueue, paused: true, pauseReason: "error", revision: 3 };
    const { result } = renderHook(() => useChatSync(SESSION), { wrapper: createWrapper(gw) });
    await waitFor(() => expect(result.current.isQueuePaused).toBe(true));

    const uiResponse = { uiId: "ui_abcdefghijklmnopqrst", round: 1, revision: 1, action: "yes", idempotencyKey: "press-1" };
    await act(async () => {
      await result.current.sendMessage("Send it?: yes", undefined, undefined, "Send it?: yes", { uiResponse });
    });
    expect(gw.requests.filter((r) => r.method === "chat.queue.enqueue")).toHaveLength(0);
    expect(gw.requests.filter((r) => r.method === "agent")).toHaveLength(1);
  });

  it("hydrates server queue from sessions.messages.open and applies live chat.queue pushes with revision guard", async () => {
    const gw = new ServerQueueMockGateway();
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: true,
      pauseReason: "user",
      revision: 3,
      items: [makeMessageItem({ idempotencyKey: "m-1", text: "From another device", state: "paused" })],
    };

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });

    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(1));
    expect(gw.requests.some((r) => r.method === "sessions.messages.open")).toBe(true);
    expect(result.current.isQueuePaused).toBe(true);
    expect(result.current.queuePauseReason).toBe("user");
    expect(result.current.queuedMessages[0]?.id).toBe("m-1");

    // Push for a different chat must be ignored.
    act(() => {
      gw.emit("chat.queue", {
        sessionKey: "agent:main:other-chat",
        paused: false,
        pauseReason: null,
        revision: 99,
        items: [],
      });
    });
    expect(result.current.queuedMessages).toHaveLength(1);
    expect(result.current.isQueuePaused).toBe(true);

    // Stale revision push must be ignored.
    act(() => {
      gw.emit("chat.queue", {
        sessionKey: SESSION,
        paused: false,
        pauseReason: null,
        revision: 2,
        items: [],
      });
    });
    expect(result.current.queuedMessages).toHaveLength(1);
    expect(result.current.isQueuePaused).toBe(true);

    // Newer revision push updates live across devices.
    act(() => {
      gw.emit("chat.queue", {
        sessionKey: SESSION,
        paused: false,
        pauseReason: null,
        revision: 4,
        items: [
          makeMessageItem({ idempotencyKey: "m-1", text: "From another device", state: "delivering", editable: false }),
          makeMessageItem({ idempotencyKey: "m-2", text: "Queued second", state: "queued" }),
        ],
      });
    });
    expect(result.current.isQueuePaused).toBe(false);
    expect(result.current.queuedMessages.map((item) => item.id)).toEqual(["m-1", "m-2"]);
    expect(result.current.queuedMessages[0]).toMatchObject({ status: "delivering" });
  });

  it("refreshes from chat.queue.list after a gateway restart instead of parking or resending", async () => {
    const gw = new ServerQueueMockGateway();
    gw.snapshot = { bootedAtMs: 1_000 };
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: false,
      pauseReason: null,
      revision: 1,
      items: [
        makeMessageItem({
          idempotencyKey: "m-restart",
          text: "Survives restart on server",
          state: "delivering",
          editable: false,
        }),
      ],
    };

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });
    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(1));

    gw.snapshot = { bootedAtMs: 2_000 };
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: false,
      pauseReason: null,
      revision: 2,
      items: [
        makeMessageItem({
          idempotencyKey: "m-restart",
          text: "Survives restart on server",
          state: "queued",
          editable: true,
        }),
      ],
    };

    act(() => {
      gw.emitStatus("disconnected");
      gw.emitStatus("connected");
    });

    await waitFor(() =>
      expect(gw.requests.some((r) => r.method === "chat.queue.list")).toBe(true),
    );
    expect(result.current.isQueuePaused).toBe(false);
    expect(result.current.queuedMessages).toHaveLength(1);
    expect(result.current.queuedMessages[0]).toMatchObject({ id: "m-restart" });
    expect(gw.requests.some((r) => r.method === "chat.send" || r.method === "agent")).toBe(false);
  });

  it("removes items via chat.queue.remove and marks Read when the agent already read the row", async () => {
    const gw = new ServerQueueMockGateway();
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: false,
      pauseReason: null,
      revision: 1,
      items: [
        makeMessageItem({ idempotencyKey: "m-cancel", text: "Take back" }),
        makeMessageItem({
          idempotencyKey: "m-read",
          text: "Already read",
          state: "steered",
          editable: false,
        }),
      ],
    };

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });
    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(2));

    await act(async () => {
      result.current.removeQueuedMessage("m-cancel");
    });
    await waitFor(() =>
      expect(result.current.queuedMessages.map((item) => item.id)).toEqual(["m-read"]),
    );
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Message removed. The agent never saw it.");

    gw.handlers.set("chat.queue.remove", async () => {
      gw.composerQueue = {
        ...gw.composerQueue,
        revision: gw.composerQueue.revision + 1,
        items: [
          makeMessageItem({
            idempotencyKey: "m-read",
            text: "Already read",
            state: "read",
            editable: false,
            cancellable: false,
            agentRead: true,
          }),
        ],
      };
      return { ok: true, payload: { cancelled: false, reason: "read", queue: gw.composerQueue } };
    });

    await act(async () => {
      result.current.removeQueuedMessage("m-read");
    });
    await waitFor(() =>
      expect(result.current.queuedMessages[0]).toMatchObject({
        id: "m-read",
        agentRead: true,
      }),
    );
    expect(mocks.toastError).toHaveBeenCalledWith(
      "The agent has already read this message, so it can’t be removed.",
    );
  });

  it("edits via chat.queue.edit and returns false on a started/read race without silent loss", async () => {
    const gw = new ServerQueueMockGateway();
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: false,
      pauseReason: null,
      revision: 1,
      items: [makeMessageItem({ idempotencyKey: "m-edit", text: "Original" })],
    };

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });
    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(1));

    let ok = false;
    await act(async () => {
      ok = Boolean(await result.current.updateQueuedMessage("m-edit", "Updated"));
    });
    expect(ok).toBe(true);
    expect(gw.requests.some((r) => r.method === "chat.queue.edit" && r.params.text === "Updated")).toBe(true);

    gw.handlers.set("chat.queue.edit", async () => ({
      ok: true,
      payload: {
        ok: false,
        reason: "started",
        queue: {
          ...gw.composerQueue,
          revision: gw.composerQueue.revision + 1,
          items: [
            makeMessageItem({
              idempotencyKey: "m-edit",
              text: "Updated",
              state: "delivering",
              editable: false,
            }),
          ],
        },
      },
    }));

    let secondOk = true;
    await act(async () => {
      secondOk = Boolean(await result.current.updateQueuedMessage("m-edit", "Too late edit"));
    });
    expect(secondOk).toBe(false);
    expect(mocks.toastError).toHaveBeenCalled();
  });

  it("reorders, clears, pauses, resumes, and queues session-settings with unsetFields via chat.queue.*", async () => {
    const gw = new ServerQueueMockGateway();
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: false,
      pauseReason: null,
      revision: 1,
      items: [
        makeMessageItem({ idempotencyKey: "m-1", text: "First" }),
        makeMessageItem({ idempotencyKey: "m-2", text: "Second" }),
      ],
    };

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });
    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(2));

    await act(async () => {
      result.current.moveQueuedMessage("m-2", "m-1");
    });
    await waitFor(() =>
      expect(gw.requests.some((r) => r.method === "chat.queue.reorder")).toBe(true),
    );
    const reorderReq = gw.requests.find((r) => r.method === "chat.queue.reorder");
    expect(reorderReq?.params.orderedIds).toEqual(["m-2", "m-1"]);

    await act(async () => {
      result.current.pauseQueue();
    });
    await waitFor(() => expect(result.current.isQueuePaused).toBe(true));

    await act(async () => {
      result.current.resumeQueue();
    });
    await waitFor(() => expect(result.current.isQueuePaused).toBe(false));

    await act(async () => {
      result.current.enqueueSessionSettingsChange({
        model: "openai/gpt-5.4",
        thinkingLevel: undefined,
      });
    });
    await waitFor(() =>
      expect(
        gw.requests.some(
          (r) => r.method === "chat.queue.enqueue" && r.params.kind === "session-settings",
        ),
      ).toBe(true),
    );
    const settingsReq = gw.requests.find(
      (r) => r.method === "chat.queue.enqueue" && r.params.kind === "session-settings",
    );
    expect(settingsReq?.params).toMatchObject({
      sessionKey: SESSION,
      kind: "session-settings",
      patch: { model: "openai/gpt-5.4" },
      unsetFields: ["thinkingLevel"],
    });

    await act(async () => {
      result.current.clearQueuedMessages();
    });
    await waitFor(() =>
      expect(gw.requests.some((r) => r.method === "chat.queue.clear")).toBe(true),
    );
  });

  it("drops transient idle preview without error or restore when server refuses duplicate_message_id", async () => {
    const gw = new ServerQueueMockGateway();
    gw.handlers.set("agent", async () => ({
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: "Duplicate message id",
        details: { reason: "duplicate_message_id" },
      },
    }));

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });
    await waitFor(() => expect(result.current.initialHistoryReady).toBe(true));

    let threw = false;
    await act(async () => {
      try {
        await result.current.sendMessage("Already delivered earlier");
      } catch {
        threw = true;
      }
    });

    expect(threw).toBe(false);
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(result.current.messages).toHaveLength(0);
    expect(result.current.queuedMessages).toHaveLength(0);
    expect(gw.requests.some((r) => r.method === "chat.history.page")).toBe(true);
  });

  it("drops idle timeline preview cleanly when agent races another device and returns status queued", async () => {
    const gw = new ServerQueueMockGateway();
    gw.handlers.set("agent", async (params) => {
      const id = String(params.idempotencyKey);
      gw.composerQueue = {
        sessionKey: SESSION,
        paused: false,
        pauseReason: null,
        revision: 1,
        items: [makeMessageItem({ idempotencyKey: id, text: String(params.message) })],
      };
      gw.emit("chat.queue", gw.composerQueue);
      return { ok: true, payload: { runId: id, status: "queued" } };
    });

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });
    await waitFor(() => expect(result.current.initialHistoryReady).toBe(true));

    await act(async () => {
      await result.current.sendMessage("Raced with another device");
    });

    expect(result.current.messages).toHaveLength(0);
    expect(result.current.queuedMessages).toHaveLength(1);
  });

  it("rejects sendMessage on pre-accept failure without writing to localStorage so the composer restores the draft", async () => {
    const gw = new ServerQueueMockGateway();
    gw.activityStatus = "running";
    gw.activeRunId = "run-active-2";
    gw.handlers.set("chat.queue.enqueue", async () => {
      throw new GatewayRequestError("Not connected", "not_connected");
    });

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });
    await waitFor(() => expect(result.current.isRunning).toBe(true));

    let caught: unknown = null;
    await act(async () => {
      try {
        await result.current.sendMessage("Do not lose this offline");
      } catch (err) {
        caught = err;
      }
    });

    expect(caught).toBeTruthy();
    expect(result.current.queuedMessages).toHaveLength(0);
    expect(window.localStorage.getItem(`player-one:chat-queue:${SESSION}`)).toBeNull();
  });

  it("falls back to chat.queue.list when sessions.messages.open is not advertised", async () => {
    const gw = new ServerQueueMockGateway();
    gw.features = null;
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: false,
      pauseReason: null,
      revision: 5,
      items: [makeMessageItem({ idempotencyKey: "m-fallback", text: "Loaded via list" })],
    };

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });

    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(1));
    expect(gw.requests.some((r) => r.method === "chat.queue.list")).toBe(true);
    expect(result.current.queuedMessages[0]?.id).toBe("m-fallback");
  });

  it("keeps a real delivery issue as the warning, and marks a message that needs a turn of its own", async () => {
    const gw = new ServerQueueMockGateway();
    gw.features = null;
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: false,
      pauseReason: null,
      revision: 6,
      items: [
        makeMessageItem({
          idempotencyKey: "m-wait",
          text: "/status",
          state: "queued",
          ownTurn: true,
        }),
        makeMessageItem({
          idempotencyKey: "m-started",
          text: "Running its own reply",
          state: "delivering",
          ownTurn: true,
          ownTurnStarted: true,
        }),
        makeMessageItem({
          idempotencyKey: "m-failed",
          text: "Could not deliver",
          state: "failed",
          steerRejectReason: "not_streaming",
          deliveryIssue: "Voice note could not be transcribed.",
          attachmentAtFault: true,
        }),
      ],
    };

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });

    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(3));
    const [waiting, started, failed] = result.current.queuedMessages;
    expect(waiting).toMatchObject({ id: "m-wait", ownTurn: true });
    expect(waiting).not.toHaveProperty("ownTurnStarted");
    expect(waiting).not.toHaveProperty("deliveryIssue", expect.anything());
    expect(started).toMatchObject({ id: "m-started", ownTurn: true, ownTurnStarted: true });
    expect(failed).toMatchObject({
      id: "m-failed",
      deliveryIssue: "Voice note could not be transcribed.",
      attachmentAtFault: true,
    });
    expect(waiting).not.toHaveProperty("attachmentAtFault");
    expect(failed).not.toHaveProperty("ownTurn");
    expect(failed).not.toHaveProperty("ownTurnStarted");
  });

  it("exposes command-line backend cliWaitReason and per-item waitReason from the server queue snapshot", async () => {
    const gw = new ServerQueueMockGateway();
    gw.features = null;
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: false,
      pauseReason: null,
      revision: 7,
      cliWaitReason: "other_chat",
      items: [
        makeMessageItem({
          idempotencyKey: "m-other-chat",
          text: "Waiting on other chat",
          state: "queued",
          ownTurn: true,
          waitReason: "other_chat",
        }),
      ],
    };

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });

    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(1));
    expect(result.current.cliWaitReason).toBe("other_chat");
    expect(result.current.queuedMessages[0]).toMatchObject({
      id: "m-other-chat",
      ownTurn: true,
      waitReason: "other_chat",
    });

    act(() => {
      gw.emit("chat.queue", {
        sessionKey: SESSION,
        paused: false,
        pauseReason: null,
        revision: 8,
        cliWaitReason: "after_reply",
        items: [
          makeMessageItem({
            idempotencyKey: "m-other-chat",
            text: "Waiting on other chat",
            state: "queued",
            ownTurn: true,
            waitReason: "after_reply",
          }),
        ],
      });
    });

    await waitFor(() => expect(result.current.cliWaitReason).toBe("after_reply"));
    expect(result.current.queuedMessages[0]).toMatchObject({
      id: "m-other-chat",
      ownTurn: true,
      waitReason: "after_reply",
    });
  });

  it("handles typed stop while busy through chat.queue.enqueue without adding stop as a queued row", async () => {
    const gw = new ServerQueueMockGateway();
    gw.activityStatus = "running";
    gw.activeRunId = "run-stop-me";
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: false,
      pauseReason: null,
      revision: 1,
      items: [makeMessageItem({ idempotencyKey: "m-pending", text: "Wait for me", state: "steered", editable: false })],
    };
    gw.handlers.set("chat.queue.enqueue", async () => {
      gw.composerQueue = {
        sessionKey: SESSION,
        paused: true,
        pauseReason: "user",
        revision: 2,
        items: [makeMessageItem({ idempotencyKey: "m-pending", text: "Wait for me", state: "paused", editable: true })],
      };
      return {
        ok: true,
        payload: { ok: true, stopped: true, aborted: true, runIds: ["run-stop-me"], queue: gw.composerQueue },
      };
    });

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });
    await waitFor(() => expect(result.current.isRunning).toBe(true));

    await act(async () => {
      await result.current.sendMessage("stop");
    });

    expect(result.current.isQueuePaused).toBe(true);
    expect(result.current.queuedMessages.map((item) => item.id)).toEqual(["m-pending"]);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("cancels a preprocessing audio queue item via chat.queue.remove when Stop is pressed", async () => {
    const gw = new ServerQueueMockGateway();
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: false,
      pauseReason: null,
      revision: 1,
      items: [
        makeMessageItem({
          idempotencyKey: "m-audio-prep",
          text: "Voice note",
          state: "preprocessing",
          processingKind: "audio",
          cancellable: true,
          editable: false,
        }),
      ],
    };

    const { result } = renderHook(() => useChatSync(SESSION), {
      wrapper: createWrapper(gw),
    });
    await waitFor(() => expect(result.current.isRunning).toBe(true));

    await act(async () => {
      await result.current.cancelRun();
    });

    expect(
      gw.requests.some(
        (r) => r.method === "chat.queue.remove" && r.params.idempotencyKey === "m-audio-prep",
      ),
    ).toBe(true);
    expect(gw.requests.some((r) => r.method === "chat.abort")).toBe(false);
    expect(result.current.queuedMessages).toHaveLength(0);
  });

  it("keeps a recorded voice note recoverable in IndexedDB when chat.queue.enqueue fails after upload", async () => {
    const gw = new ServerQueueMockGateway();
    gw.activityStatus = "running";
    gw.activeRunId = "run-voice-fail";
    gw.handlers.set("chat.queue.enqueue", async () => ({
      ok: false,
      error: { code: "UNAVAILABLE", message: "gateway restarting" },
    }));

    const store = getVoiceMediaStore();
    await store.open();
    const job = await store.createJob({
      ownerId: SESSION,
      sessionKey: SESSION,
      mimeType: "audio/webm",
      fileName: "recording.webm",
    });
    await store.finaliseJob(job.id, {
      sequence: 0,
      blob: new Blob(["opus-voice-bytes"], { type: "audio/webm" }),
    });

    const uploadSpy = vi.spyOn(chatAttachmentStore, "uploadChatAttachment").mockResolvedValueOnce({
      workspaceId: "ws-main",
      path: "attachments/2026/dec/16/recording.webm",
      fileName: "recording.webm",
      mimeType: "audio/webm",
      size: 16,
    });

    try {
      const { result } = renderHook(() => useChatSync(SESSION, { agentId: "main" }), {
        wrapper: createWrapper(gw),
      });
      await waitFor(() => expect(result.current.isRunning).toBe(true));

      let caught: unknown = null;
      await act(async () => {
        try {
          await result.current.sendMessage(
            "",
            undefined,
            [{
              mimeType: "audio/webm",
              fileName: "recording.webm",
              size: 16,
              localVoiceJobId: job.id,
              origin: "voice-recorder",
            }],
            "Voice note",
            { requireDurableOutbox: true },
          );
        } catch (err) {
          caught = err;
        }
      });

      expect(caught).toBeInstanceOf(SendPreAcceptError);
      expect(mocks.toastError).toHaveBeenCalledTimes(1);
      // The server refused the enqueue after upload succeeded; the IndexedDB job
      // must remain in a recoverable status ("ready") with its cached workspaceRef
      // so a reload or chat switch still recovers it without re-uploading.
      const savedJob = await store.getJob(job.id);
      expect(savedJob).toMatchObject({
        id: job.id,
        status: "ready",
        workspaceRef: {
          workspaceId: "ws-main",
          path: "attachments/2026/dec/16/recording.webm",
          origin: "voice-recorder",
        },
      });
    } finally {
      uploadSpy.mockRestore();
      await store.deleteJob(job.id).catch(() => undefined);
    }
  });

  it("enqueues a paperclip audio file with its caption while busy and rejects cleanly on failure", async () => {
    const gw = new ServerQueueMockGateway();
    gw.activityStatus = "running";
    gw.activeRunId = "run-paperclip-audio";

    const { result } = renderHook(() => useChatSync(SESSION, { agentId: "main" }), {
      wrapper: createWrapper(gw),
    });
    await waitFor(() => expect(result.current.isRunning).toBe(true));

    const paperclipRef = {
      workspaceId: "ws-main",
      path: "attachments/2026/dec/16/tone.webm",
      fileName: "tone.webm",
      mimeType: "audio/webm",
      size: 4096,
    };
    const textWithManifest = chatAttachmentStore.appendAttachmentManifest(
      "R139-q2-voice: check this clip",
      [paperclipRef],
    );

    await act(async () => {
      await result.current.sendMessage(
        textWithManifest,
        undefined,
        [{ ...paperclipRef, url: "https://signed/tone.webm" }],
        "R139-q2-voice: check this clip",
      );
    });

    const enqueue = gw.requests.find((r) => r.method === "chat.queue.enqueue");
    expect(enqueue).toBeDefined();
    expect(enqueue?.params).toMatchObject({
      sessionKey: SESSION,
      kind: "message",
      text: textWithManifest,
      displayText: "R139-q2-voice: check this clip",
    });
    // Paperclip audio stays in the <chat-attachments> manifest and is never sent as a transcribable attachment.
    expect(enqueue?.params.attachments).toBeUndefined();
    expect(result.current.queuedMessages).toHaveLength(1);
  });
});

// What the runtime sends for a message typed while the chat is busy, printed at main be19c86df9 by the runtime's own
// queue store and delivery service (`createSessionInputQueueStore` + `enqueueComposerMessage`, the code
// `chat.queue.enqueue` calls): the answer's item, and the same row in the `chat.queue` pushes that follow it while the
// running reply takes the steer (`queued`, then `delivering`, then `steered`, about 2 ms apart). Only the ids and the
// text are each test's own.
const RUNTIME_QUEUED_ROW = {
  deliveryId: "eadd97c8-2881-4041-bf42-7a2f489cefb5",
  idempotencyKey: "4f7d2c1e-9a3b-4c8e-b2d1-6e5f4a3b2c1d",
  kind: "message",
  state: "queued",
  text: "Also, move the Thursday glazing class to Studio A if it is free.",
  displayText: "Also, move the Thursday glazing class to Studio A if it is free.",
  cancellable: true,
  editable: true,
  agentRead: false,
  createdAt: 1797518031853,
  updatedAt: 1797518031853,
} satisfies MockServerQueueItem;
const RUNTIME_STEERED_ROW = {
  ...RUNTIME_QUEUED_ROW,
  state: "steered",
  editable: false,
  updatedAt: 1797518031855,
} satisfies MockServerQueueItem;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("a settings change in the chat's queue", () => {
  const SESSION = "agent:main:server-queue";
  const calls = (gw: ServerQueueMockGateway) =>
    gw.requests.filter((r) => r.method === "chat.queue.enqueue").map((r) => r.params.kind);

  it("keeps a message sent right after it behind it, while the server is still answering", async () => {
    const gw = new ServerQueueMockGateway();
    gw.activityStatus = "running";
    gw.activeRunId = "run-busy";
    const answer = deferred<{ ok: boolean; payload?: unknown }>();
    gw.handlers.set("chat.queue.enqueue", async (params) =>
      params.kind === "session-settings" ? answer.promise : { ok: true, payload: { queue: gw.composerQueue } },
    );
    const { result } = renderHook(() => useChatSync(SESSION), { wrapper: createWrapper(gw) });
    await waitFor(() => expect(result.current.isRunning).toBe(true));

    let taken!: false | Promise<boolean>;
    let sent!: Promise<unknown>;
    await act(async () => {
      taken = result.current.enqueueSessionSettingsChange({ poolId: "g1" });
      sent = result.current.sendMessage("On the new pool");
    });
    expect(calls(gw)).toEqual(["session-settings"]);

    await act(async () => {
      answer.resolve({ ok: true, payload: { queue: gw.composerQueue } });
      expect(await taken).toBe(true);
      await sent;
    });
    expect(calls(gw)).toEqual(["session-settings", "message"]);
  });

  it("answers false when the server refuses it", async () => {
    const gw = new ServerQueueMockGateway();
    gw.handlers.set("chat.queue.enqueue", async () => ({ ok: false, error: { message: "missing scope" } }));
    const { result } = renderHook(() => useChatSync(SESSION), { wrapper: createWrapper(gw) });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    await act(async () => {
      expect(await result.current.enqueueSessionSettingsChange({ poolId: "g1" })).toBe(false);
    });
  });

  const typed = (seq: number, id: string) => ({
    role: "user",
    content: "First",
    timestamp: seq,
    __playerOne: { id: `row-${seq}`, seq, clientMessageId: id },
  });
  const refusal = (seq: number, id: string) => ({
    role: "user",
    content: "[system] Claude Code was not started.",
    timestamp: seq,
    playerOneSystem: { type: "api-error", severity: "error", data: { runId: id, rawError: "Claude Code was not started." } },
    __playerOne: { id: `row-${seq}`, seq },
  });
  const reply = (seq: number) => ({ role: "assistant", content: "Done.", timestamp: seq, __playerOne: { id: `row-${seq}`, seq } });

  it.each([
    ["behind a first message in an empty chat", [], "first-message"],
    ["behind a first message after a refused one that stayed in the chat", [typed(1, "a"), refusal(2, "a")], "first-message"],
    ["directly once a message was taken after a refused one", [typed(1, "a"), refusal(2, "a"), typed(3, "b")], null],
    ["directly in a chat that has answered, though a later message failed", [typed(1, "a"), reply(2), typed(3, "b"), refusal(4, "b")], null],
  ])("goes in %s, while a message waits", async (_name, history, expected) => {
    const gw = new ServerQueueMockGateway();
    gw.historyMessages = history;
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: false,
      pauseReason: null,
      revision: 1,
      items: [makeMessageItem({ idempotencyKey: "note", text: "Voice note" })],
    };
    const { result } = renderHook(() => useChatSync(SESSION), { wrapper: createWrapper(gw) });
    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(1));
    await waitFor(() => expect(result.current.messages.length).toBe(history.length));
    expect(result.current.settingsChangeMustQueue()).toBe(expected);
  });

  it("shows why the server could not apply it", async () => {
    const gw = new ServerQueueMockGateway();
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: true,
      pauseReason: "error",
      revision: 1,
      items: [
        makeSettingsItem({
          idempotencyKey: "s-1",
          patch: { poolId: "g1", model: "openai/gpt-5.4" },
          state: "failed",
          deliveryIssue: "No account for gpt-5.4 is in G1.",
        }),
      ],
    };
    const { result } = renderHook(() => useChatSync(SESSION), { wrapper: createWrapper(gw) });
    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(1));
    expect(result.current.queuedMessages[0]).toMatchObject({
      kind: "session-settings",
      deliveryIssue: "No account for gpt-5.4 is in G1.",
    });
  });
});

describe("a message sent while the chat is busy shows in the queue at once", () => {
  const SESSION = "agent:main:server-queue";
  const TYPED = "Also, move the Thursday glazing class to Studio A if it is free.";

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  function enqueueCalls(gw: ServerQueueMockGateway) {
    return gw.requests.filter((r) => r.method === "chat.queue.enqueue");
  }

  /** The runtime's row for a send, with the send's own id and text. */
  function runtimeRow(base: MockServerQueueItem, id: string, text: string, deliveryId = `del-${id}`): MockServerQueueItem {
    return { ...base, deliveryId, idempotencyKey: id, text, displayText: text };
  }

  function snapshotOf(revision: number, items: MockServerQueueItem[]): MockQueueSnapshot {
    return { sessionKey: SESSION, paused: false, pauseReason: null, revision, items };
  }

  async function busyChat(gw: ServerQueueMockGateway) {
    gw.activityStatus = "running";
    gw.activeRunId = "run-busy";
    const hook = renderHook(() => useChatSync(SESSION), { wrapper: createWrapper(gw) });
    await waitFor(() => expect(hook.result.current.isRunning).toBe(true));
    return hook;
  }

  it("draws the row before the server answers, and the server's row takes its place unchanged", async () => {
    const gw = new ServerQueueMockGateway();
    const answer = deferred<{ ok: boolean; payload?: unknown }>();
    gw.handlers.set("chat.queue.enqueue", async () => answer.promise);
    const { result } = await busyChat(gw);

    let sent!: Promise<unknown>;
    await act(async () => {
      sent = result.current.sendMessage(TYPED, undefined, undefined, TYPED);
    });

    // Nothing has come back from the server, and the row is already there.
    await waitFor(() => expect(enqueueCalls(gw)).toHaveLength(1));
    const id = String(enqueueCalls(gw)[0]!.params.idempotencyKey);
    expect(result.current.queuedMessages).toHaveLength(1);
    const pendingRow = result.current.queuedMessages[0]!;
    expect(pendingRow).toMatchObject({
      kind: "message",
      id,
      pending: true,
      state: "queued",
      editable: false,
      cancellable: false,
    });
    expect(result.current.messages.some((m) => JSON.stringify(m.content).includes(TYPED))).toBe(false);

    // The runtime publishes its snapshot before it answers: the server's row takes the pending row's place.
    const queued = runtimeRow(RUNTIME_QUEUED_ROW, id, TYPED);
    await act(async () => {
      gw.composerQueue = snapshotOf(1, [queued]);
      gw.emit("chat.queue", gw.composerQueue);
    });
    expect(result.current.queuedMessages).toHaveLength(1);
    const serverRow = result.current.queuedMessages[0]!;
    expect(serverRow).toMatchObject({ kind: "message", id, state: "queued", editable: true, cancellable: true });
    expect(serverRow).not.toHaveProperty("pending");
    if (pendingRow.kind !== "message" || serverRow.kind !== "message") throw new Error("expected message rows");
    // Drawn the same: the summary comes from the same text, and the label from the same state.
    expect(serverRow.preview.content).toEqual(pendingRow.preview.content);
    expect(serverRow.editText).toBe(pendingRow.editText);
    expect(serverRow.status).toBe(pendingRow.status);

    await act(async () => {
      answer.resolve({ ok: true, payload: { ok: true, item: queued, queue: snapshotOf(1, [queued]) } });
      await sent;
    });
    await act(async () => {
      gw.composerQueue = snapshotOf(3, [runtimeRow(RUNTIME_STEERED_ROW, id, TYPED)]);
      gw.emit("chat.queue", gw.composerQueue);
    });
    expect(result.current.queuedMessages.map((row) => [row.id, row.kind === "message" ? row.state : null])).toEqual([
      [id, "steered"],
    ]);
    expect(enqueueCalls(gw)).toHaveLength(1);
  });

  it("takes the row away when the server refuses, and rejects so the composer gets the text back", async () => {
    const gw = new ServerQueueMockGateway();
    const answer = deferred<{ ok: boolean; payload?: unknown }>();
    gw.handlers.set("chat.queue.enqueue", async () => answer.promise);
    const { result } = await busyChat(gw);

    let sent!: Promise<unknown>;
    await act(async () => {
      sent = result.current.sendMessage(TYPED, undefined, undefined, TYPED);
      sent.catch(() => {});
    });
    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(1));
    expect(result.current.queuedMessages[0]).toMatchObject({ pending: true });

    await act(async () => {
      answer.reject(new GatewayRequestError("Not connected", "not_connected"));
      await sent.catch(() => {});
    });
    await expect(sent).rejects.toBeInstanceOf(SendPreAcceptError);
    expect(result.current.queuedMessages).toHaveLength(0);
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect(enqueueCalls(gw)).toHaveLength(1);
  });

  it("keeps two quick sends in the order they were typed, each sent once", async () => {
    const gw = new ServerQueueMockGateway();
    const firstStored = deferred<void>();
    let stored: MockServerQueueItem[] = [];
    let revision = 0;
    // Like the gateway, each request runs on its own: the first takes longer to store than the second.
    gw.handlers.set("chat.queue.enqueue", async (params) => {
      const id = String(params.idempotencyKey);
      if (enqueueCalls(gw).length === 1) await firstStored.promise;
      const row = runtimeRow(RUNTIME_QUEUED_ROW, id, String(params.text));
      stored = [...stored, row];
      revision += 1;
      gw.composerQueue = snapshotOf(revision, stored);
      gw.emit("chat.queue", gw.composerQueue);
      return { ok: true, payload: { ok: true, item: row, queue: gw.composerQueue } };
    });
    const { result } = await busyChat(gw);

    const first = "First: book the kiln for Friday.";
    const second = "Second: then tell the Tuesday class.";
    let sentFirst!: Promise<unknown>;
    let sentSecond!: Promise<unknown>;
    await act(async () => {
      sentFirst = result.current.sendMessage(first, undefined, undefined, first);
    });
    await waitFor(() => expect(enqueueCalls(gw)).toHaveLength(1));
    await act(async () => {
      sentSecond = result.current.sendMessage(second, undefined, undefined, second);
    });

    // Both show at once, in the order typed; the second waits for the first to be stored before it goes out.
    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(2));
    expect(result.current.queuedMessages.map((row) => row.kind === "message" && row.editText)).toEqual([first, second]);
    expect(enqueueCalls(gw)).toHaveLength(1);

    await act(async () => {
      firstStored.resolve();
      await sentFirst;
      await sentSecond;
    });

    const ids = enqueueCalls(gw).map((call) => String(call.params.idempotencyKey));
    expect(enqueueCalls(gw).map((call) => call.params.text)).toEqual([first, second]);
    expect(new Set(ids).size).toBe(2);
    expect(stored.map((row) => row.text)).toEqual([first, second]);
    expect(result.current.queuedMessages.map((row) => [row.id, "pending" in row])).toEqual([
      [ids[0], false],
      [ids[1], false],
    ]);
  });

  it("sends a message typed while an earlier one is still on its way to the queue behind it, not to the agent", async () => {
    const gw = new ServerQueueMockGateway();
    const firstStored = deferred<void>();
    let stored: MockServerQueueItem[] = [];
    gw.handlers.set("chat.queue.enqueue", async (params) => {
      if (enqueueCalls(gw).length === 1) await firstStored.promise;
      const row = runtimeRow(RUNTIME_QUEUED_ROW, String(params.idempotencyKey), String(params.text));
      stored = [...stored, row];
      gw.composerQueue = snapshotOf(stored.length, stored);
      return { ok: true, payload: { ok: true, item: row, queue: gw.composerQueue } };
    });
    // An idle chat: a long recorded voice note still goes to the server queue (a durable reference send).
    const { result } = renderHook(() => useChatSync(SESSION), { wrapper: createWrapper(gw) });
    await waitFor(() => expect(result.current.initialHistoryReady).toBe(true));
    expect(result.current.isRunning).toBe(false);

    let sentVoice!: Promise<unknown>;
    let sentTyped!: Promise<unknown>;
    await act(async () => {
      sentVoice = result.current.sendMessage("Voice note", undefined, [{
        mimeType: "audio/webm",
        origin: "voice-recorder",
        workspaceId: "ws-main",
        path: "attachments/2026/dec/17/note.webm",
        fileName: "note.webm",
        size: 50 * 1024 * 1024,
      }], "Voice note");
    });
    await waitFor(() => expect(enqueueCalls(gw)).toHaveLength(1));
    await act(async () => {
      sentTyped = result.current.sendMessage("And the typed follow-up");
    });

    expect(gw.requests.some((r) => r.method === "agent" || r.method === "chat.send")).toBe(false);
    await act(async () => {
      firstStored.resolve();
      await sentVoice;
      await sentTyped;
    });
    expect(gw.requests.some((r) => r.method === "agent" || r.method === "chat.send")).toBe(false);
    expect(stored.map((row) => row.text)).toEqual(["Voice note", "And the typed follow-up"]);
  });

  it("gives a typed stop no row: the runtime stops the reply and never lists it", async () => {
    const gw = new ServerQueueMockGateway();
    let answer = deferred<{ ok: boolean; payload?: unknown }>();
    gw.handlers.set("chat.queue.enqueue", async () => answer.promise);
    const { result } = await busyChat(gw);

    for (const stop of ["stop", "/stop", "Please stop!"]) {
      answer = deferred<{ ok: boolean; payload?: unknown }>();
      let sent!: Promise<unknown>;
      await act(async () => {
        sent = result.current.sendMessage(stop, undefined, undefined, stop);
      });
      await waitFor(() => expect(enqueueCalls(gw).some((call) => call.params.text === stop)).toBe(true));
      expect(result.current.queuedMessages).toHaveLength(0);
      await act(async () => {
        answer.resolve({
          ok: true,
          payload: { ok: true, stopped: true, aborted: true, runIds: ["run-busy"], queue: snapshotOf(0, []) },
        });
        await sent;
      });
    }
    expect(result.current.queuedMessages).toHaveLength(0);
  });

  it("keeps the queue's rows the same array as other rows land, so the panel's move is not started again", async () => {
    const gw = new ServerQueueMockGateway();
    const { result } = await busyChat(gw);
    const before = result.current.queuedMessages;
    await act(async () => {
      gw.emit("session.message", {
        sessionKey: SESSION,
        messageId: "row-elsewhere",
        messageSeq: 90,
        message: { role: "assistant", content: [{ type: "text", text: "A row that is not in the queue" }], __playerOne: { id: "row-elsewhere", seq: 90 } },
      });
    });
    expect(JSON.stringify(result.current.messages)).toContain("A row that is not in the queue");
    expect(result.current.queuedMessages).toBe(before);
  });
});

describe("a settings change that leaves the chat's queue", () => {
  const SESSION = "agent:main:server-queue";
  const settings = (state: MockServerQueueItem["state"]) =>
    makeSettingsItem({ idempotencyKey: "s-1", patch: { model: "openai/gpt-5.4", fastMode: true }, state });

  it.each<[string, MockServerQueueItem["state"][], { applied: number; removed: number }]>([
    ["applied once the server put it into the chat", ["applying"], { applied: 1, removed: 0 }],
    ["removed when it was taken out before that", [], { applied: 0, removed: 1 }],
  ])("is reported as %s", async (_name, steps, expected) => {
    const gw = new ServerQueueMockGateway();
    const push = (revision: number, items: MockServerQueueItem[]) => {
      gw.composerQueue = { sessionKey: SESSION, paused: false, pauseReason: null, revision, items };
      act(() => gw.emit("chat.queue", gw.composerQueue));
    };
    gw.composerQueue = { ...gw.composerQueue, revision: 1, items: [settings("queued")] };
    const onQueuedSessionSettingsApplied = vi.fn();
    const onQueuedSessionSettingsRemoved = vi.fn();
    const { result } = renderHook(
      () => useChatSync(SESSION, { onQueuedSessionSettingsApplied, onQueuedSessionSettingsRemoved }),
      { wrapper: createWrapper(gw) },
    );
    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(1));

    steps.forEach((state, index) => push(index + 2, [settings(state)]));
    push(9, []);
    expect(onQueuedSessionSettingsApplied).toHaveBeenCalledTimes(expected.applied);
    expect(onQueuedSessionSettingsRemoved).toHaveBeenCalledTimes(expected.removed);
  });
});

describe("waiting messages with manifest attachments keep attachment blocks on their preview", () => {
  const SESSION = "agent:main:server-queue";
  const PDF = {
    workspaceId: "ws-main",
    path: "attachments/brief.pdf",
    fileName: "brief.pdf",
    mimeType: "application/pdf",
    size: 4096,
  };
  const NOTES = {
    workspaceId: "ws-main",
    path: "attachments/notes.txt",
    fileName: "notes.txt",
    mimeType: "text/plain",
    size: 512,
  };
  const PHOTO = {
    workspaceId: "ws-main",
    path: "attachments/photo.png",
    fileName: "photo.png",
    mimeType: "image/png",
    size: 2048,
  };
  const VOICE = {
    workspaceId: "ws-main",
    path: "attachments/recording.webm",
    fileName: "recording.webm",
    mimeType: "audio/webm",
    size: 1024,
    origin: "voice-recorder" as const,
  };

  function blockTypes(preview: { content: unknown }): string[] {
    if (!Array.isArray(preview.content)) return [];
    return (preview.content as Array<{ type?: string }>)
      .map((block) => block.type ?? "")
      .filter((type) => type === "file" || type === "image" || type === "audio");
  }

  it("keeps manifest-carried files, uploaded pictures, and mixed voice + draft files without double-counting", async () => {
    const gw = new ServerQueueMockGateway();
    gw.activityStatus = "running";
    gw.activeRunId = "run-busy";
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: false,
      pauseReason: null,
      revision: 1,
      items: [
        makeMessageItem({
          idempotencyKey: "q-one-pdf",
          text: chatAttachmentStore.appendAttachmentManifest("Please review this", [PDF]),
        }),
        makeMessageItem({
          idempotencyKey: "q-two-files",
          text: chatAttachmentStore.appendAttachmentManifest("Two docs", [PDF, NOTES]),
        }),
        makeMessageItem({
          idempotencyKey: "q-pdf-and-photo",
          text: chatAttachmentStore.appendAttachmentManifest("Doc and picture", [PDF, PHOTO]),
        }),
        makeMessageItem({
          idempotencyKey: "q-voice-and-pdf",
          text: chatAttachmentStore.appendAttachmentManifest("Voice plus doc", [PDF, VOICE]),
          attachments: [VOICE],
        }),
      ],
    };

    const { result } = renderHook(() => useChatSync(SESSION), { wrapper: createWrapper(gw) });
    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(4));

    const rows = result.current.queuedMessages;
    expect(rows[0]?.kind === "message" ? blockTypes(rows[0].preview) : []).toEqual(["file"]);
    expect(rows[1]?.kind === "message" ? blockTypes(rows[1].preview) : []).toEqual(["file", "file"]);
    expect(rows[2]?.kind === "message" ? blockTypes(rows[2].preview) : []).toEqual(["file", "image"]);
    expect(rows[3]?.kind === "message" ? blockTypes(rows[3].preview) : []).toEqual(["audio", "file"]);
  });

  it("sends idempotencyKey on chat.queue.resume for one failed row and omits it for whole-queue resume", async () => {
    const gw = new ServerQueueMockGateway();
    gw.composerQueue = {
      sessionKey: SESSION,
      paused: false,
      pauseReason: null,
      revision: 1,
      items: [
        makeMessageItem({
          idempotencyKey: "m-fail-1",
          text: "First failed",
          state: "failed",
          deliveryIssue: "Rate limit reached",
        }),
        makeMessageItem({
          idempotencyKey: "m-fail-2",
          text: "Second failed",
          state: "failed",
          deliveryIssue: "Rate limit reached",
        }),
      ],
    };

    const { result } = renderHook(() => useChatSync(SESSION), { wrapper: createWrapper(gw) });
    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(2));

    await act(async () => {
      result.current.resumeQueue("m-fail-2");
    });
    await waitFor(() =>
      expect(gw.requests.filter((r) => r.method === "chat.queue.resume")).toHaveLength(1),
    );
    expect(gw.requests.find((r) => r.method === "chat.queue.resume")?.params).toEqual({
      sessionKey: SESSION,
      idempotencyKey: "m-fail-2",
    });
    expect(result.current.queuedMessages.map((row) => row.kind === "message" ? [row.id, row.state] : [])).toEqual([
      ["m-fail-1", "failed"],
      ["m-fail-2", "queued"],
    ]);

    await act(async () => {
      result.current.resumeQueue();
    });
    await waitFor(() =>
      expect(gw.requests.filter((r) => r.method === "chat.queue.resume")).toHaveLength(2),
    );
    const secondResume = gw.requests.filter((r) => r.method === "chat.queue.resume")[1];
    expect(secondResume?.params).toEqual({ sessionKey: SESSION });
    expect(result.current.queuedMessages.map((row) => row.kind === "message" ? [row.id, row.state] : [])).toEqual([
      ["m-fail-1", "queued"],
      ["m-fail-2", "queued"],
    ]);
  });
});

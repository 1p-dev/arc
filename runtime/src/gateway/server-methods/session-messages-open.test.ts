import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn(),
  prioritizeSessionLocator: vi.fn(),
  readChatHistoryPage: vi.fn(),
  resolveChatActivitySnapshot: vi.fn(),
  isSessionWorkInFlight: vi.fn(),
  readComposerQueueSnapshotForSession: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ warn: mocks.warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

vi.mock("../composer-queue-runtime.js", () => ({
  emptyComposerQueueSnapshot: (sessionKey: string) => ({
    sessionKey,
    paused: false,
    pauseReason: null,
    revision: 0,
    items: [],
  }),
  readComposerQueueSnapshotForSession: (sessionKey: string) => mocks.readComposerQueueSnapshotForSession(sessionKey),
}));

vi.mock("../chat-history-index.js", () => ({
  prioritizeSessionLocator: mocks.prioritizeSessionLocator,
}));

vi.mock("../session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
}));

vi.mock("./chat-history-page.js", () => ({
  readChatHistoryPage: mocks.readChatHistoryPage,
  readChatHistoryPageAsync: async (...args: unknown[]) => mocks.readChatHistoryPage(...args),
}));

vi.mock("./chat.js", () => ({
  resolveChatActivitySnapshot: mocks.resolveChatActivitySnapshot,
  isSessionWorkInFlight: mocks.isSessionWorkInFlight,
}));

import { CHAT_OPEN_MAX_HISTORY_BYTES, sessionMessagesOpenHandlers } from "./session-messages-open.js";

beforeEach(() => {
  mocks.loadSessionEntry.mockReset();
  mocks.prioritizeSessionLocator.mockReset();
  mocks.readChatHistoryPage.mockReset();
  mocks.resolveChatActivitySnapshot.mockReset();
  mocks.warn.mockReset();
  // Fail-closed default: leniency for a missing transcript must be opted into
  // by an explicit true, never inherited from an unset mock.
  mocks.isSessionWorkInFlight.mockReset().mockResolvedValue(false);
  mocks.readComposerQueueSnapshotForSession.mockReset().mockImplementation((sessionKey: string) => ({
    sessionKey,
    paused: false,
    pauseReason: null,
    revision: 0,
    items: [],
  }));
});

function handlerOptions(params: Record<string, unknown>, order: string[], respond = vi.fn(), subscribeResult = true) {
  return {
    req: { id: "messages-open", type: "req", method: "sessions.messages.open", params },
    params,
    client: { connId: "conn-one" },
    isWebchatConnect: () => false,
    respond,
    context: {
      subscribeSessionMessageEvents: () => {
        order.push("subscribe");
        return subscribeResult;
      },
      unsubscribeSessionMessageEvents: () => {
        order.push("unsubscribe");
      },
    },
  } as never;
}

describe("sessions.messages.open", () => {
  it("subscribes and captures history before yielding for activity", async () => {
    const order: string[] = [];
    const respond = vi.fn();
    const history = {
      sessionKey: "agent:main:main",
      sessionId: "session-one",
      messages: [{ role: "assistant", content: "Already durable." }],
      hasMore: false,
      oldestSeq: 1,
      totalCount: 1,
      latestSeq: 1,
      lineage: "lineage-one",
      throughSeq: 1,
      rev: "rev-one",
      resetRequired: false,
      playerOneSessionVersion: 4,
    };
    const activity = {
      sessionKey: "agent:main:main",
      status: null,
      activeRunId: null,
      queuedRunPending: false,
    };
    mocks.loadSessionEntry.mockReturnValue({
      canonicalKey: "agent:main:main",
      entry: { sessionId: "session-one" },
    });
    mocks.readChatHistoryPage.mockImplementationOnce(() => {
      order.push("history");
      return { ok: true, payload: history };
    });
    mocks.resolveChatActivitySnapshot.mockImplementationOnce(async () => {
      order.push("activity");
      return activity;
    });

    await sessionMessagesOpenHandlers["sessions.messages.open"](
      handlerOptions({ key: "agent:main:main", limit: 175 }, order, respond),
    );

    expect(order).toEqual(["subscribe", "history", "activity"]);
    expect(mocks.prioritizeSessionLocator).toHaveBeenCalledWith("agent:main:main", "watched");
    expect(mocks.readChatHistoryPage).toHaveBeenCalledWith({
      sessionKey: "agent:main:main",
      limit: 175,
      maxBytes: CHAT_OPEN_MAX_HISTORY_BYTES,
    });
    expect(mocks.resolveChatActivitySnapshot).toHaveBeenCalledWith("agent:main:main", expect.anything(), {
      ownerVisibility: false,
    });
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        subscribed: true,
        key: "agent:main:main",
        history,
        activity,
        composerQueue: {
          sessionKey: "agent:main:main",
          paused: false,
          pauseReason: null,
          revision: 0,
          items: [],
        },
        watermark: {
          sessionId: "session-one",
          lineage: "lineage-one",
          latestSeq: 1,
          totalCount: 1,
          throughSeq: 1,
          rev: "rev-one",
          playerOneSessionVersion: 4,
        },
      },
      undefined,
    );
  });

  it("keeps the subscription and answers sessionPending when the session does not exist yet", async () => {
    const order: string[] = [];
    const respond = vi.fn();
    const error = {
      code: "INVALID_REQUEST",
      message: "No session for agent:main:aa:new-chat",
      details: { reason: "session_not_found" },
    };
    mocks.loadSessionEntry.mockReturnValue({
      canonicalKey: "agent:main:aa:new-chat",
      entry: undefined,
    });
    mocks.readChatHistoryPage.mockImplementationOnce(() => {
      order.push("history");
      return { ok: false, error };
    });

    await sessionMessagesOpenHandlers["sessions.messages.open"](
      handlerOptions({ key: "agent:main:aa:new-chat", limit: 175 }, order, respond),
    );

    // No unsubscribe: the pending subscription is the whole point -- durable
    // rows must stream to this connection once the first send creates the
    // session, or the flushed outbox row can never observe its echo.
    expect(order).toEqual(["subscribe", "history"]);
    expect(mocks.resolveChatActivitySnapshot).not.toHaveBeenCalled();
    // Unconditional: with no session at all there is nothing that could be
    // lost, so this path must not acquire the in-flight gate by accident.
    expect(mocks.isSessionWorkInFlight).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        subscribed: true,
        key: "agent:main:aa:new-chat",
        sessionPending: true,
        composerQueue: {
          sessionKey: "agent:main:aa:new-chat",
          paused: false,
          pauseReason: null,
          revision: 0,
          items: [],
        },
      },
      undefined,
    );
  });

  it("rolls back a newly added subscription when the bounded history snapshot fails", async () => {
    const order: string[] = [];
    const respond = vi.fn();
    const error = {
      code: "INVALID_REQUEST",
      message: "Could not locate transcript file.",
      details: { reason: "transcript_not_found" },
    };
    mocks.loadSessionEntry.mockReturnValue({
      canonicalKey: "agent:main:empty",
      entry: { sessionId: "session-empty" },
    });
    mocks.readChatHistoryPage.mockImplementationOnce(() => {
      order.push("history");
      return { ok: false, error };
    });

    await sessionMessagesOpenHandlers["sessions.messages.open"](
      handlerOptions({ key: "agent:main:empty", limit: 175 }, order, respond),
    );

    // A missing transcript on an IDLE session is a real fault and stays loud.
    // This is one half of the discriminating pair: same reason code as the
    // in-flight test below, opposite gate, opposite outcome.
    expect(order).toEqual(["subscribe", "history", "unsubscribe"]);
    expect(mocks.isSessionWorkInFlight).toHaveBeenCalledWith("agent:main:empty", expect.anything());
    expect(mocks.resolveChatActivitySnapshot).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(false, undefined, error);
  });

  it("keeps an existing subscription when the bounded history snapshot fails", async () => {
    const order: string[] = [];
    const respond = vi.fn();
    const error = {
      code: "INVALID_REQUEST",
      message: "Could not locate transcript file.",
      details: { reason: "transcript_not_found" },
    };
    mocks.loadSessionEntry.mockReturnValue({
      canonicalKey: "agent:main:existing",
      entry: { sessionId: "session-existing" },
    });
    mocks.readChatHistoryPage.mockImplementationOnce(() => {
      order.push("history");
      return { ok: false, error };
    });

    await sessionMessagesOpenHandlers["sessions.messages.open"](
      handlerOptions({ key: "agent:main:existing" }, order, respond, false),
    );

    expect(order).toEqual(["subscribe", "history"]);
    expect(respond).toHaveBeenCalledWith(false, undefined, error);
  });

  it("rolls back a new subscription when the history reader throws", async () => {
    const order: string[] = [];
    const failure = new Error("history index failed");
    mocks.loadSessionEntry.mockReturnValue({
      canonicalKey: "agent:main:broken",
      entry: { sessionId: "session-broken" },
    });
    mocks.readChatHistoryPage.mockImplementationOnce(() => {
      order.push("history");
      throw failure;
    });

    await expect(
      sessionMessagesOpenHandlers["sessions.messages.open"](handlerOptions({ key: "agent:main:broken" }, order)),
    ).rejects.toBe(failure);

    expect(order).toEqual(["subscribe", "history", "unsubscribe"]);
    expect(mocks.resolveChatActivitySnapshot).not.toHaveBeenCalled();
  });

  it("still opens when activity metadata is unavailable", async () => {
    const order: string[] = [];
    const respond = vi.fn();
    const history = {
      sessionKey: "agent:main:main",
      sessionId: "session-one",
      messages: [],
      hasMore: false,
      oldestSeq: null,
      totalCount: 0,
      latestSeq: 0,
      lineage: "lineage-one",
      throughSeq: 0,
      rev: "rev-one",
      resetRequired: false,
    };
    mocks.loadSessionEntry.mockReturnValue({
      canonicalKey: "agent:main:main",
      entry: { sessionId: "session-one" },
    });
    mocks.readChatHistoryPage.mockImplementationOnce(() => {
      order.push("history");
      return { ok: true, payload: history };
    });
    mocks.resolveChatActivitySnapshot.mockImplementationOnce(async () => {
      order.push("activity");
      throw new Error("catalog unavailable");
    });

    await sessionMessagesOpenHandlers["sessions.messages.open"](
      handlerOptions({ key: "agent:main:main" }, order, respond),
    );

    expect(order).toEqual(["subscribe", "history", "activity"]);
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        subscribed: true,
        history,
        activity: null,
      }),
      undefined,
    );
    // The page then opens with no pin from this read, so the swallowed throw gets a line. It names the
    // error's type, never its text, which can carry anything the failing read held.
    expect(mocks.warn).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalledWith("evt=chat-open-activity-unavailable session=agent:main:main error=Error");
  });

  it("requires a live connection before doing snapshot work", async () => {
    const respond = vi.fn();
    const options = handlerOptions({ key: "agent:main:main" }, [], respond) as {
      client: { connId?: string };
    };
    options.client = {};

    await sessionMessagesOpenHandlers["sessions.messages.open"](options as never);

    expect(mocks.readChatHistoryPage).not.toHaveBeenCalled();
    expect(mocks.loadSessionEntry).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        subscribed: false,
        key: "agent:main:main",
      },
      undefined,
    );
  });

  it("rejects an invalid page limit before subscribing", async () => {
    const order: string[] = [];
    const respond = vi.fn();

    await sessionMessagesOpenHandlers["sessions.messages.open"](
      handlerOptions({ key: "agent:main:main", limit: 0 }, order, respond),
    );

    expect(order).toEqual([]);
    expect(mocks.loadSessionEntry).not.toHaveBeenCalled();
    expect(mocks.readChatHistoryPage).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "INVALID_REQUEST",
        message: expect.stringContaining("invalid sessions.messages.open params"),
      }),
    );
  });
  it("answers sessionPending when the transcript is missing while work is in flight", async () => {
    const order: string[] = [];
    const respond = vi.fn();
    const error = {
      code: "INVALID_REQUEST",
      message: "Could not locate transcript file.",
      details: { reason: "transcript_not_found" },
    };
    mocks.loadSessionEntry.mockReturnValue({
      canonicalKey: "agent:main:aa:first-turn",
      entry: { sessionId: "session-first-turn" },
    });
    mocks.readChatHistoryPage.mockImplementationOnce(() => {
      order.push("history");
      return { ok: false, error };
    });
    // A brand-new chat reloaded mid-first-turn: the session exists, its
    // transcript file is not on disk until that turn flushes.
    mocks.isSessionWorkInFlight.mockResolvedValue(true);

    await sessionMessagesOpenHandlers["sessions.messages.open"](
      handlerOptions({ key: "agent:main:aa:first-turn", limit: 175 }, order, respond),
    );

    // No unsubscribe: keeping the subscription is the point, so the durable
    // rows reach this tab and its outbox row can retire instead of sitting in
    // "delivering" for the rest of the turn.
    expect(order).toEqual(["subscribe", "history"]);
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        subscribed: true,
        key: "agent:main:aa:first-turn",
        sessionPending: true,
        composerQueue: {
          sessionKey: "agent:main:aa:first-turn",
          paused: false,
          pauseReason: null,
          revision: 0,
          items: [],
        },
      },
      undefined,
    );
  });

  it("stays loud when the in-flight check itself fails", async () => {
    const order: string[] = [];
    const respond = vi.fn();
    const error = {
      code: "INVALID_REQUEST",
      message: "Could not locate transcript file.",
      details: { reason: "transcript_not_found" },
    };
    mocks.loadSessionEntry.mockReturnValue({
      canonicalKey: "agent:main:unreadable",
      entry: { sessionId: "session-unreadable" },
    });
    mocks.readChatHistoryPage.mockImplementationOnce(() => {
      order.push("history");
      return { ok: false, error };
    });
    mocks.isSessionWorkInFlight.mockRejectedValue(new Error("session store unreadable"));

    await sessionMessagesOpenHandlers["sessions.messages.open"](
      handlerOptions({ key: "agent:main:unreadable", limit: 175 }, order, respond),
    );

    // Fail closed. An unreadable activity snapshot must not buy leniency, or a
    // broken store would silently render every missing transcript as an empty
    // chat -- the exact failure this gate exists to prevent.
    expect(order).toEqual(["subscribe", "history", "unsubscribe"]);
    expect(respond).toHaveBeenCalledWith(false, undefined, error);
  });
});

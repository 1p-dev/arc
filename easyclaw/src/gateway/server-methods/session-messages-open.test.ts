import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn(),
  prioritizeSessionLocator: vi.fn(),
  readChatHistoryPage: vi.fn(),
  resolveChatActivitySnapshot: vi.fn(),
}));

vi.mock("../chat-history-index.js", () => ({
  prioritizeSessionLocator: mocks.prioritizeSessionLocator,
}));

vi.mock("../session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
}));

vi.mock("./chat-history-page.js", () => ({
  readChatHistoryPage: mocks.readChatHistoryPage,
}));

vi.mock("./chat.js", () => ({
  resolveChatActivitySnapshot: mocks.resolveChatActivitySnapshot,
}));

import {
  CHAT_OPEN_MAX_HISTORY_BYTES,
  sessionMessagesOpenHandlers,
} from "./session-messages-open.js";

beforeEach(() => {
  mocks.loadSessionEntry.mockReset();
  mocks.prioritizeSessionLocator.mockReset();
  mocks.readChatHistoryPage.mockReset();
  mocks.resolveChatActivitySnapshot.mockReset();
});

function handlerOptions(
  params: Record<string, unknown>,
  order: string[],
  respond = vi.fn(),
  subscribeResult = true,
) {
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
      easySessionVersion: 4,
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
    expect(mocks.resolveChatActivitySnapshot).toHaveBeenCalledWith(
      "agent:main:main",
      expect.anything(),
    );
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        subscribed: true,
        key: "agent:main:main",
        history,
        activity,
        watermark: {
          sessionId: "session-one",
          lineage: "lineage-one",
          latestSeq: 1,
          totalCount: 1,
          throughSeq: 1,
          rev: "rev-one",
          easySessionVersion: 4,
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
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        subscribed: true,
        key: "agent:main:aa:new-chat",
        sessionPending: true,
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

    expect(order).toEqual(["subscribe", "history", "unsubscribe"]);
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
      sessionMessagesOpenHandlers["sessions.messages.open"](
        handlerOptions({ key: "agent:main:broken" }, order),
      ),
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
});

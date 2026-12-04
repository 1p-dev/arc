/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { isSessionNotFoundResponse, useChatSync } from "@/hooks/useChatSync";

type RpcResponse = {
  ok: boolean;
  payload?: unknown;
  error?: {
    code?: string;
    message?: string;
    retryable?: boolean;
    details?: { code?: string; reason?: string };
  };
};

class SessionNotFoundGateway {
  status: "connected" | "disconnected" | "reconnecting" = "connected";
  error = null;
  httpBaseUrl = "mock://gateway";
  snapshot: { bootedAtMs?: number } | null = { bootedAtMs: 1_000 };
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = {
    methods: ["chat.history.page"],
    events: [],
  };
  historyPageHandler: (params: Record<string, unknown>) => Promise<RpcResponse> | RpcResponse = () => ({
    ok: true,
    payload: {
      sessionId: "sess-1",
      messages: [],
      hasMore: false,
      oldestSeq: null,
      latestSeq: 0,
      totalCount: 0,
      lineage: "lin-1",
      throughSeq: 0,
      rev: "rev-0",
    },
  });
  messagesOpenPending = false;
  private subs = new Map<string, Set<(payload: unknown) => void>>();
  private statusSubs = new Set<(status: string) => void>();

  request = vi.fn(async (method: string, params: Record<string, unknown> = {}): Promise<RpcResponse> => {
    if (method === "sessions.messages.open") {
      if (this.messagesOpenPending) {
        return {
          ok: true,
          payload: { subscribed: true, key: params.key, sessionPending: true },
        };
      }
      const page = await this.historyPageHandler({ sessionKey: params.key, limit: params.limit });
      if (!page.ok) return page;
      const history = page.payload as Record<string, unknown>;
      return {
        ok: true,
        payload: {
          subscribed: true,
          key: params.key,
          history,
          activity: { status: null, activeRunId: null, sessionActivity: { state: "idle", active: false } },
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
    if (method === "sessions.messages.subscribe") {
      return { ok: true, payload: { subscribed: true } };
    }
    if (method === "sessions.messages.unsubscribe") {
      return { ok: true, payload: { unsubscribed: true } };
    }
    if (method === "chat.history.page") {
      return await this.historyPageHandler(params);
    }
    if (method === "chat.activity") {
      return {
        ok: true,
        payload: { status: null, activeRunId: null, sessionActivity: { state: "idle", active: false } },
      };
    }
    return { ok: true, payload: {} };
  });

  on(event: string, cb: (payload: unknown) => void) {
    let set = this.subs.get(event);
    if (!set) {
      set = new Set();
      this.subs.set(event, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  }

  onStatus(cb: (status: string) => void) {
    this.statusSubs.add(cb);
    return () => {
      this.statusSubs.delete(cb);
    };
  }

  emitStatus(status: "connected" | "disconnected" | "reconnecting") {
    this.status = status;
    for (const cb of this.statusSubs) cb(status);
  }

  historyPageCalls(): Array<[string, Record<string, unknown>]> {
    return this.request.mock.calls.filter(
      ([method]) => method === "chat.history.page",
    ) as Array<[string, Record<string, unknown>]>;
  }
}

function createWrapper(gateway: SessionNotFoundGateway) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <GatewayContext.Provider value={gateway as never}>
        {children}
      </GatewayContext.Provider>
    );
  };
}

function noSessionResponse(sessionKey: string): RpcResponse {
  return {
    ok: false,
    error: {
      code: "INVALID_REQUEST",
      message: `No session for ${sessionKey}`,
      details: { reason: "session_not_found" },
    },
  };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("isSessionNotFoundResponse", () => {
  it("recognizes terminal session_not_found errors and ignores transient or unwritten-transcript errors", () => {
    expect(isSessionNotFoundResponse(noSessionResponse("agent:main:aa:dead") as never)).toBe(true);
    expect(
      isSessionNotFoundResponse({
        ok: false,
        error: { code: "INVALID_REQUEST", message: "No session for agent:main:aa:legacy" },
      } as never),
    ).toBe(true);
    expect(
      isSessionNotFoundResponse({
        ok: false,
        error: { code: "session_not_found", message: "Missing" },
      } as never),
    ).toBe(true);
    expect(
      isSessionNotFoundResponse({
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message: "Could not locate transcript file.",
          details: { reason: "transcript_not_found" },
        },
      } as never),
    ).toBe(false);
    expect(
      isSessionNotFoundResponse({
        ok: false,
        error: { code: "UNAVAILABLE", message: "timeout", retryable: true },
      } as never),
    ).toBe(false);
    expect(isSessionNotFoundResponse({ ok: true } as never)).toBe(false);
  });
});

describe("useChatSync terminal session_not_found handling", () => {
  it("stops polling immediately after the first No session response on direct chat.history.page open", async () => {
    vi.useFakeTimers();
    const gateway = new SessionNotFoundGateway();
    const deadKey = "agent:main:aa:deleted-direct";
    gateway.historyPageHandler = () => noSessionResponse(deadKey);

    const { result } = renderHook(
      () => useChatSync(deadKey, { agentId: "main" }),
      { wrapper: createWrapper(gateway) },
    );

    await act(async () => {
      await flushMicrotasks();
    });

    expect(result.current.sessionNotFound).toBe(true);
    expect(result.current.isLoadingHistory).toBe(false);
    expect(gateway.historyPageCalls()).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await flushMicrotasks();
    });
    expect(gateway.historyPageCalls()).toHaveLength(1);

    // Reconnect and tab visibility return must not resume polling the dead key.
    await act(async () => {
      gateway.emitStatus("disconnected");
      gateway.emitStatus("connected");
      Object.defineProperty(document, "hidden", { value: true, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await flushMicrotasks();
    });

    expect(gateway.historyPageCalls()).toHaveLength(1);
    expect(result.current.sessionNotFound).toBe(true);
  });

  it("stops polling after the first No session heartbeat when sessions.messages.open returned sessionPending", async () => {
    vi.useFakeTimers();
    const gateway = new SessionNotFoundGateway();
    const staleKey = "agent:main:aa:stale-bookmark";
    gateway.features = { methods: ["sessions.messages.open", "chat.history.page"], events: [] };
    gateway.messagesOpenPending = true;
    gateway.historyPageHandler = () => noSessionResponse(staleKey);

    const { result } = renderHook(
      () => useChatSync(staleKey, { agentId: "main" }),
      { wrapper: createWrapper(gateway) },
    );

    await act(async () => {
      await flushMicrotasks();
    });

    expect(result.current.isLoadingHistory).toBe(false);
    expect(result.current.sessionNotFound).toBe(false);
    expect(gateway.historyPageCalls()).toHaveLength(0);

    // First heartbeat hits chat.history.page and learns the session is gone.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      await flushMicrotasks();
    });

    expect(result.current.sessionNotFound).toBe(true);
    expect(gateway.historyPageCalls()).toHaveLength(1);

    // Hours of idle timers + reconnect never ask for it again.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      gateway.emitStatus("disconnected");
      gateway.emitStatus("connected");
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await flushMicrotasks();
    });

    expect(gateway.historyPageCalls()).toHaveLength(1);
  });

  it("stops delta polling on the first No session response after an open chat is trashed or deleted", async () => {
    vi.useFakeTimers();
    const gateway = new SessionNotFoundGateway();
    const key = "agent:main:aa:trashed-while-open";
    let trashed = false;
    gateway.historyPageHandler = () => {
      if (trashed) return noSessionResponse(key);
      return {
        ok: true,
        payload: {
          sessionId: "sess-live",
          messages: [
            {
              role: "assistant",
              content: "Hello before trash",
              __playerOne: { id: "msg-1", seq: 1 },
            },
          ],
          hasMore: false,
          oldestSeq: 1,
          latestSeq: 1,
          totalCount: 1,
          lineage: "lin-live",
          throughSeq: 1,
          rev: "rev-1",
        },
      };
    };

    const { result } = renderHook(
      () => useChatSync(key, { agentId: "main" }),
      { wrapper: createWrapper(gateway) },
    );

    await act(async () => {
      await flushMicrotasks();
    });

    expect(result.current.sessionNotFound).toBe(false);
    expect(result.current.messages).toHaveLength(1);
    const callsBeforeTrash = gateway.historyPageCalls().length;

    trashed = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      await flushMicrotasks();
    });

    expect(result.current.sessionNotFound).toBe(true);
    expect(gateway.historyPageCalls()).toHaveLength(callsBeforeTrash + 1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      gateway.emitStatus("disconnected");
      gateway.emitStatus("connected");
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await flushMicrotasks();
    });

    expect(gateway.historyPageCalls()).toHaveLength(callsBeforeTrash + 1);
  });

  it("continues polling and recovers normally on transient network and timeout errors", async () => {
    vi.useFakeTimers();
    const gateway = new SessionNotFoundGateway();
    const key = "agent:main:aa:transient-failure";
    let attempt = 0;
    gateway.historyPageHandler = () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("network timeout");
      }
      if (attempt === 2) {
        return {
          ok: false,
          error: { code: "UNAVAILABLE", message: "gateway restarting", retryable: true },
        };
      }
      if (attempt === 3) {
        return {
          ok: false,
          error: { code: "TIMEOUT", message: "request timed out", retryable: true },
        };
      }
      return {
        ok: true,
        payload: {
          sessionId: "sess-recovered",
          messages: [
            {
              role: "assistant",
              content: "Recovered after blip",
              __playerOne: { id: "msg-rec", seq: 1 },
            },
          ],
          hasMore: false,
          oldestSeq: 1,
          latestSeq: 1,
          totalCount: 1,
          lineage: "lin-rec",
          throughSeq: 1,
          rev: "rev-rec",
        },
      };
    };

    const { result } = renderHook(
      () => useChatSync(key, { agentId: "main" }),
      { wrapper: createWrapper(gateway) },
    );

    await act(async () => {
      await flushMicrotasks();
    });
    expect(result.current.sessionNotFound).toBe(false);
    expect(result.current.messages).toHaveLength(0);

    // Backoff after transient failure is 120s; advance across retries until recovery.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
      await flushMicrotasks();
    });
    expect(result.current.sessionNotFound).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
      await flushMicrotasks();
    });
    expect(result.current.sessionNotFound).toBe(false);
    expect(JSON.stringify(result.current.messages)).toContain("Recovered after blip");
  });

  it("clears sessionNotFound and resumes polling when switching to a valid session key", async () => {
    vi.useFakeTimers();
    const gateway = new SessionNotFoundGateway();
    const deadKey = "agent:main:aa:dead-one";
    const liveKey = "agent:main:aa:live-one";
    gateway.historyPageHandler = (params) => {
      if (params.sessionKey === deadKey) return noSessionResponse(deadKey);
      return {
        ok: true,
        payload: {
          sessionId: "sess-live-2",
          messages: [
            {
              role: "assistant",
              content: "Live session content",
              __playerOne: { id: "msg-live", seq: 1 },
            },
          ],
          hasMore: false,
          oldestSeq: 1,
          latestSeq: 1,
          totalCount: 1,
          lineage: "lin-live-2",
          throughSeq: 1,
          rev: "rev-live-2",
        },
      };
    };

    const { result, rerender } = renderHook(
      ({ sessionKey }: { sessionKey: string }) => useChatSync(sessionKey, { agentId: "main" }),
      {
        initialProps: { sessionKey: deadKey },
        wrapper: createWrapper(gateway),
      },
    );

    await act(async () => {
      await flushMicrotasks();
    });
    expect(result.current.sessionNotFound).toBe(true);

    rerender({ sessionKey: liveKey });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(result.current.sessionNotFound).toBe(false);
    expect(JSON.stringify(result.current.messages)).toContain("Live session content");
  });
});

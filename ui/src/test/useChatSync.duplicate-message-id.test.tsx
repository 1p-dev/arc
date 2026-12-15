/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useChatSync } from "@/hooks/useChatSync";

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));

type RpcResponse = { ok: boolean; payload?: unknown; error?: unknown };

const DUPLICATE_REFUSAL: RpcResponse = {
  ok: false,
  error: {
    code: "INVALID_REQUEST",
    message: "duplicate message id",
    details: { reason: "duplicate_message_id" },
  },
};

class DuplicateTestGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://gateway";
  snapshot: { bootedAtMs?: number } | null = null;
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = {
    methods: ["chat.history.page", "chat.queue.list", "chat.queue.enqueue"],
    events: ["chat.queue"],
  };
  historyCalls = 0;
  agentResponse: RpcResponse = DUPLICATE_REFUSAL;
  chatSendResponse: RpcResponse = DUPLICATE_REFUSAL;
  appendResponse: RpcResponse = DUPLICATE_REFUSAL;
  enqueueResponse: RpcResponse = DUPLICATE_REFUSAL;
  private subs = new Map<string, Set<(payload: unknown) => void>>();

  request = vi.fn(async (method: string, params?: Record<string, unknown>): Promise<RpcResponse> => {
    if (method === "chat.history.page") {
      this.historyCalls += 1;
      return {
        ok: true,
        payload: {
          sessionId: "session-dup-1",
          messages: [],
          hasMore: false,
          oldestSeq: null,
          latestSeq: 0,
          totalCount: 0,
          lineage: "lineage-dup-1",
          throughSeq: 0,
          rev: "[]",
        },
      };
    }
    if (method === "chat.queue.list") {
      return {
        ok: true,
        payload: {
          sessionKey: typeof params?.sessionKey === "string" ? params.sessionKey : "",
          revision: 1,
          paused: false,
          pauseReason: null,
          items: [],
        },
      };
    }
    if (method === "chat.activity") {
      return {
        ok: true,
        payload: {
          status: null,
          activeRunId: null,
          sessionActivity: { state: "idle", active: false },
        },
      };
    }
    if (method === "agent") return this.agentResponse;
    if (method === "chat.send") return this.chatSendResponse;
    if (method === "chat.appendMessage") return this.appendResponse;
    if (method === "chat.queue.enqueue") return this.enqueueResponse;
    return { ok: true, payload: {} };
  });

  on(event: string, cb: (payload: unknown) => void) {
    let set = this.subs.get(event);
    if (!set) {
      set = new Set();
      this.subs.set(event, set);
    }
    set.add(cb);
    return () => set.delete(cb);
  }

  subscribe(event: string, cb: (payload: unknown) => void) {
    return this.on(event, cb);
  }

  onStatus() {
    return () => {};
  }
}

function renderSync(gateway: DuplicateTestGateway, sessionKey: string, options?: { remoteAgent?: boolean; hostedChat?: boolean }) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <GatewayContext.Provider value={gateway as unknown as never}>{children}</GatewayContext.Provider>
  );
  return renderHook(() => useChatSync(sessionKey, options), { wrapper });
}

describe("useChatSync duplicate_message_id refusal shim (T-1214 Step 1)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mocks.toastError.mockReset();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("drops stale outbox item without pausing queue or toasting on agent duplicate_message_id refusal", async () => {
    const gateway = new DuplicateTestGateway();
    const { result } = renderSync(gateway, "agent:main:dup-agent");

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const historyBeforeSend = gateway.historyCalls;

    await act(async () => {
      await result.current.sendMessage("Already delivered earlier");
    });

    await waitFor(() => {
      expect(result.current.queuedMessages).toEqual([]);
      expect(gateway.historyCalls).toBeGreaterThan(historyBeforeSend);
    });
    expect(result.current.isQueuePaused).toBe(false);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("drops stale outbox item without pausing queue on remote chat.send duplicate_message_id refusal", async () => {
    const gateway = new DuplicateTestGateway();
    const { result } = renderSync(gateway, "agent:remote:dup-chat", { remoteAgent: true });

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const historyBeforeSend = gateway.historyCalls;

    await act(async () => {
      await result.current.sendMessage("Already sent to remote");
    });

    await waitFor(() => {
      expect(result.current.queuedMessages).toEqual([]);
      expect(gateway.historyCalls).toBeGreaterThan(historyBeforeSend);
    });
    expect(result.current.isQueuePaused).toBe(false);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("treats hosted chat.queue.enqueue duplicate_message_id refusal as already delivered without pausing or toasting", async () => {
    const gateway = new DuplicateTestGateway();
    const { result } = renderSync(gateway, "agent:main:a2a:hosted-dup", { hostedChat: true });

    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    const historyBeforeSend = gateway.historyCalls;

    await act(async () => {
      await result.current.sendMessage("Already delivered to hosted chat");
    });

    await waitFor(() => {
      expect(result.current.queuedMessages).toEqual([]);
      expect(gateway.historyCalls).toBeGreaterThan(historyBeforeSend);
    });
    expect(result.current.isQueuePaused).toBe(false);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});

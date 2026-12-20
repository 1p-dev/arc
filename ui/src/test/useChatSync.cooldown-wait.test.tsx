/** @vitest-environment jsdom */

// The UI run indicator (`isRunning`) stays false while the only thing pending
// is an account cooldown wait (`waiting_for_reset`), exposes the structured
// `cooldownWait` payload for the UI surface, clears it on Stop, and lets a
// model pick go straight to `sessions.patch` instead of queueing.

import "fake-indexeddb/auto";
import { type ReactNode, useEffect } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import {
  ChatModelProvider,
  useChatModel,
  useChatModelChatStartedRef,
  useChatModelSessionKeyRef,
  useChatModelSessionSettingsQueueRef,
} from "@/contexts/ChatModelContext";
import { useChatSync } from "@/hooks/useChatSync";

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

const SESSION_KEY = "agent:main:subagent:a2a-cooldown-ui";
const RESET_AT_ISO = "2026-12-19T15:03:38.000Z";

class CooldownWaitMockGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://cooldown-wait-gateway";
  snapshot: { bootedAtMs?: number } | null = { bootedAtMs: 1_000 };
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = {
    methods: ["sessions.messages.open"],
    events: ["chat.queue", "session.message", "sessions.changed"],
  };

  waiting: { until: string; account: string; queuedCount: number } | null = {
    until: RESET_AT_ISO,
    account: "Frank Work ChatGPT",
    queuedCount: 2,
  };

  requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  handlers = new Map<string, Set<(payload: unknown) => void>>();

  onStatus = (_handler: (status: string) => void) => () => {};

  on = (event: string, handler: (payload: unknown) => void) => {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  };

  emit(event: string, payload: unknown) {
    for (const handler of this.handlers.get(event) ?? []) {
      handler(payload);
    }
  }

  private buildActivity() {
    if (this.waiting) {
      return {
        sessionKey: SESSION_KEY,
        status: "waiting",
        activeRunId: null,
        queuedRunPending: false,
        acceptPending: null,
        autoContinuationPending: null,
        providerOverride: "openai-codex",
        modelOverride: "gpt-6.3-astra",
        activity: {
          sessionKey: SESSION_KEY,
          state: "waiting_for_reset",
          active: false,
          compacting: false,
          awaitingUser: false,
          source: "session_status",
          status: "waiting",
          cooldownWait: this.waiting,
          updatedAt: Date.now(),
        },
      };
    }
    return {
      sessionKey: SESSION_KEY,
      status: "stopped",
      activeRunId: null,
      queuedRunPending: false,
      acceptPending: null,
      autoContinuationPending: null,
      providerOverride: "anthropic",
      modelOverride: "claude-fable-5-2",
      activity: {
        sessionKey: SESSION_KEY,
        state: "stopped",
        active: false,
        compacting: false,
        awaitingUser: false,
        source: "session_status",
        status: "stopped",
        updatedAt: Date.now(),
      },
    };
  }

  request = async (method: string, params: Record<string, unknown> = {}) => {
    this.requests.push({ method, params });
    const activity = this.buildActivity();
    switch (method) {
      case "sessions.messages.open":
        return {
          ok: true,
          payload: {
            subscribed: true,
            key: SESSION_KEY,
            history: {
              sessionId: "sess-cooldown-ui",
              messages: [
                {
                  id: "m1",
                  seq: 1,
                  role: "user",
                  content: [{ type: "text", text: "Earlier prompt" }],
                  timestamp: 1_700_000_000_000,
                },
              ],
              totalCount: 1,
              latestSeq: 1,
              throughSeq: 1,
              hasMore: false,
              rev: 1,
              lineage: "lin-1",
            },
            activity,
            composerQueue: {
              sessionKey: SESSION_KEY,
              paused: false,
              pauseReason: null,
              revision: 1,
              items: [],
            },
            watermark: {
              sessionId: "sess-cooldown-ui",
              lineage: "lin-1",
              latestSeq: 1,
              totalCount: 1,
              throughSeq: 1,
              rev: 1,
            },
          },
        };
      case "chat.activity":
        return { ok: true, payload: activity };
      case "chat.history.page":
        return {
          ok: true,
          payload: {
            sessionId: "sess-cooldown-ui",
            messages: [],
            totalCount: 1,
            latestSeq: 1,
            throughSeq: 1,
            hasMore: false,
            rev: 1,
            lineage: "lin-1",
          },
        };
      case "sessions.patch":
        this.waiting = null;
        return {
          ok: true,
          payload: {
            ok: true,
            key: SESSION_KEY,
            entry: {
              sessionId: "sess-cooldown-ui",
              providerOverride: "anthropic",
              modelOverride: "claude-fable-5-2",
            },
            resolved: {
              modelProvider: "anthropic",
              model: "claude-fable-5-2",
            },
          },
        };
      case "chat.abort":
        this.waiting = null;
        return { ok: true, payload: { ok: true, aborted: true, runIds: [] } };
      case "sessions.messages.close":
        return { ok: true, payload: {} };
      default:
        return { ok: true, payload: {} };
    }
  };
}

describe("useChatSync cooldown wait state", () => {
  it("keeps isRunning false during waiting_for_reset, exposes cooldownWait, and routes model switches directly to sessions.patch", async () => {
    const gw = new CooldownWaitMockGateway();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <GatewayContext.Provider value={gw as never}>
        <ChatModelProvider>{children}</ChatModelProvider>
      </GatewayContext.Provider>
    );

    const { result } = renderHook(
      () => {
        const sync = useChatSync(SESSION_KEY);
        const model = useChatModel();
        const sessionKeyRef = useChatModelSessionKeyRef();
        const chatStartedRef = useChatModelChatStartedRef();
        const sessionSettingsQueueRef = useChatModelSessionSettingsQueueRef();
        useEffect(() => {
          sessionKeyRef.current = SESSION_KEY;
          chatStartedRef.current = true;
          sessionSettingsQueueRef.current = sync.enqueueSessionSettingsChange;
          model.notifyRunState(sync.isRunning);
        }, [sessionKeyRef, chatStartedRef, sessionSettingsQueueRef, model, sync.isRunning, sync.enqueueSessionSettingsChange]);
        return { sync, model };
      },
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.sync.messages.length).toBeGreaterThan(0);
    });

    // Run indicator must be false while only a cooldown wait is pending (never "thinking").
    expect(result.current.sync.isRunning).toBe(false);
    expect(result.current.sync.cooldownWait).toEqual({
      until: RESET_AT_ISO,
      account: "Frank Work ChatGPT",
      queuedCount: 2,
    });

    // Picking a model while waiting goes straight to sessions.patch instead of chat.queue.enqueue.
    await act(async () => {
      result.current.model.selectModel("anthropic/claude-fable-5-2");
    });

    await waitFor(() => {
      expect(gw.requests.some((r) => r.method === "sessions.patch")).toBe(true);
    });
    expect(
      gw.requests.some((r) => r.method === "chat.queue.enqueue" && r.params.kind === "session-settings"),
    ).toBe(false);
  });
});

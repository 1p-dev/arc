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
  useChatModelSessionSettingsAppliedRef,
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

  waiting: { until: string; account?: string; queuedCount: number; outage?: true } | null = {
    until: RESET_AT_ISO,
    account: "Frank Work ChatGPT",
    queuedCount: 2,
  };
  messages: unknown[] = [
    {
      id: "m1",
      seq: 1,
      role: "user",
      content: [{ type: "text", text: "Earlier prompt" }],
      timestamp: 1_700_000_000_000,
    },
  ];
  queued: unknown[] = [];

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
              messages: this.messages,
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
              items: this.queued,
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
      case "sessions.patch": {
        const keepWaiting = params.model === "openai-codex/gpt-6.3-mini";
        if (!keepWaiting) {
          this.waiting = null;
        }
        return {
          ok: true,
          payload: {
            ok: true,
            key: SESSION_KEY,
            entry: {
              sessionId: "sess-cooldown-ui",
              providerOverride: keepWaiting ? "openai-codex" : "anthropic",
              modelOverride: keepWaiting ? "gpt-6.3-mini" : "claude-fable-5-2",
              ...(keepWaiting
                ? {
                    status: "waiting",
                    waiting: { until: Date.parse(RESET_AT_ISO), account: "Frank Work ChatGPT" },
                  }
                : {}),
            },
            resolved: {
              modelProvider: keepWaiting ? "openai-codex" : "anthropic",
              model: keepWaiting ? "gpt-6.3-mini" : "claude-fable-5-2",
            },
          },
        };
      }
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
        const sessionSettingsAppliedRef = useChatModelSessionSettingsAppliedRef();
        useEffect(() => {
          sessionKeyRef.current = SESSION_KEY;
          chatStartedRef.current = true;
          sessionSettingsQueueRef.current = sync.enqueueSessionSettingsChange;
          sessionSettingsAppliedRef.current = sync.notifyDirectSessionSettingsApplied;
          model.notifyRunState(sync.isRunning);
        }, [
          sessionKeyRef,
          chatStartedRef,
          sessionSettingsQueueRef,
          sessionSettingsAppliedRef,
          model,
          sync.isRunning,
          sync.enqueueSessionSettingsChange,
          sync.notifyDirectSessionSettingsApplied,
        ]);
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

    // Picking a healthy model while waiting goes straight to sessions.patch and clears the waiting line immediately.
    await act(async () => {
      result.current.model.selectModel("anthropic/claude-fable-5-2");
    });

    await waitFor(() => {
      expect(gw.requests.some((r) => r.method === "sessions.patch")).toBe(true);
    });
    expect(
      gw.requests.some((r) => r.method === "chat.queue.enqueue" && r.params.kind === "session-settings"),
    ).toBe(false);
    await waitFor(() => {
      expect(result.current.sync.cooldownWait).toBeNull();
    });
  });

  it("lets a model pick go straight through when a chat's first message waits out an outage", async () => {
    const gw = new CooldownWaitMockGateway();
    gw.waiting = { until: RESET_AT_ISO, queuedCount: 1, outage: true };
    gw.messages = [];
    gw.queued = [
      {
        deliveryId: "d-1",
        idempotencyKey: "first",
        kind: "message",
        state: "queued",
        text: "Hello",
        cancellable: true,
        editable: true,
        agentRead: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const wrapper = ({ children }: { children: ReactNode }) => (
      <GatewayContext.Provider value={gw as never}>
        <ChatModelProvider>{children}</ChatModelProvider>
      </GatewayContext.Provider>
    );
    const { result } = renderHook(() => useChatSync(SESSION_KEY), { wrapper });

    await waitFor(() => expect(result.current.queuedMessages).toHaveLength(1));
    await waitFor(() =>
      expect(result.current.cooldownWait).toEqual({ until: RESET_AT_ISO, queuedCount: 1, outage: true }),
    );
    // Queued behind the message it is meant to free, the pick would wait for it.
    expect(result.current.settingsChangeMustQueue()).toBeNull();
  });

  it("clears cooldownWait via refreshSessionSettings when sessions.changed(patch) reflects a released wait", async () => {
    const gw = new CooldownWaitMockGateway();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <GatewayContext.Provider value={gw as never}>
        <ChatModelProvider>{children}</ChatModelProvider>
      </GatewayContext.Provider>
    );

    const { result } = renderHook(() => useChatSync(SESSION_KEY), { wrapper });

    await waitFor(() => {
      expect(result.current.cooldownWait).toEqual({
        until: RESET_AT_ISO,
        account: "Frank Work ChatGPT",
        queuedCount: 2,
      });
    });

    // Another tab or agent switches the model, clearing the server cooldown wait
    // and emitting sessions.changed(reason: "patch").
    gw.waiting = null;
    await act(async () => {
      gw.emit("sessions.changed", {
        sessionKey: SESSION_KEY,
        reason: "patch",
      });
    });

    await waitFor(() => {
      expect(result.current.cooldownWait).toBeNull();
    });
  });

  it("keeps cooldownWait visible when sessions.patch switches to another still-cooling model", async () => {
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
        const sessionSettingsAppliedRef = useChatModelSessionSettingsAppliedRef();
        useEffect(() => {
          sessionKeyRef.current = SESSION_KEY;
          chatStartedRef.current = true;
          sessionSettingsAppliedRef.current = sync.notifyDirectSessionSettingsApplied;
          model.notifyRunState(sync.isRunning);
        }, [sessionKeyRef, chatStartedRef, sessionSettingsAppliedRef, model, sync.isRunning, sync.notifyDirectSessionSettingsApplied]);
        return { sync, model };
      },
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.sync.cooldownWait).not.toBeNull();
    });

    await act(async () => {
      result.current.model.selectModel("openai-codex/gpt-6.3-mini");
    });

    await waitFor(() => {
      expect(gw.requests.some((r) => r.method === "sessions.patch")).toBe(true);
    });
    expect(result.current.sync.cooldownWait).toEqual({
      until: RESET_AT_ISO,
      account: "Frank Work ChatGPT",
      queuedCount: 2,
    });
  });
});

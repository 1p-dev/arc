import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  const toastError = vi.fn();
  return {
    gateway: {
      status: "disconnected",
      request,
      on: vi.fn(() => vi.fn()),
      onStatus: vi.fn(() => vi.fn()),
    },
    request,
    toastError,
  };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));
vi.mock("sonner", () => ({ toast: { error: state.toastError } }));

import {
  ChatModelProvider,
  useChatModel,
  useChatModelChatStartedRef,
  useChatModelSessionSettingsQueueRef,
  useChatModelSessionKeyRef,
} from "@/contexts/ChatModelContext";

let modelContext: ReturnType<typeof useChatModel> | null = null;

function Probe({
  liveSessionKey,
  queueSessionSettings,
}: {
  liveSessionKey?: string;
  queueSessionSettings?: (patch: Record<string, unknown>) => boolean;
}) {
  modelContext = useChatModel();
  const chatStartedRef = useChatModelChatStartedRef();
  const sessionSettingsQueueRef = useChatModelSessionSettingsQueueRef();
  const sessionKeyRef = useChatModelSessionKeyRef();
  if (liveSessionKey) {
    chatStartedRef.current = true;
    sessionKeyRef.current = liveSessionKey;
  }
  sessionSettingsQueueRef.current = queueSessionSettings ?? null;
  return null;
}

describe("ChatModelProvider voice-first session", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    modelContext = null;
    state.request.mockResolvedValue({
      ok: true,
      payload: {
        entry: {
          providerOverride: "openai",
          modelOverride: "gpt-5.4",
        },
      },
    });
  });

  afterEach(() => cleanup());

  it("patches and consumes a model selected before voice creates the chat", async () => {
    render(
      <ChatModelProvider agentId="main">
        <Probe />
      </ChatModelProvider>,
    );

    const context = modelContext;
    if (!context) throw new Error("Chat model context did not mount");

    act(() => context.selectModel("openai/gpt-5.4"));
    let applied: Awaited<ReturnType<typeof context.applyPendingSessionSettings>> = null;
    await act(async () => {
      applied = await context.applyPendingSessionSettings("agent:main:aa:voice-first");
    });

    expect(applied).toEqual({ model: "openai/gpt-5.4" });
    expect(state.request).toHaveBeenCalledWith("sessions.patch", {
      key: "agent:main:aa:voice-first",
      model: "openai/gpt-5.4",
    });
    expect(modelContext?.activeModel).toBe("openai/gpt-5.4");
    expect(modelContext?.consumePendingSessionSettings()).toEqual({
      model: "openai/gpt-5.4",
    });

    act(() => context.selectModel("openai/gpt-5.4"));
    if (!applied) throw new Error("Pending model settings were not applied");
    context.confirmPendingSessionSettings(applied);
    expect(modelContext?.consumePendingSessionSettings()).toEqual({});
  });

  it("reapplies a newer selection made while the prepared session is patching", async () => {
    let resolveFirst!: (value: unknown) => void;
    state.request
      .mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          entry: {
            providerOverride: "anthropic",
            modelOverride: "claude-sonnet-4-6",
          },
        },
      });

    render(
      <ChatModelProvider agentId="main">
        <Probe />
      </ChatModelProvider>,
    );
    const context = modelContext;
    if (!context) throw new Error("Chat model context did not mount");

    act(() => context.selectModel("openai/gpt-5.4"));
    let applying!: ReturnType<typeof context.applyPendingSessionSettings>;
    await act(async () => {
      applying = context.applyPendingSessionSettings("agent:main:aa:voice-first");
      await Promise.resolve();
    });
    act(() => context.selectModel("anthropic/claude-sonnet-4-6"));

    let applied: Awaited<typeof applying> = null;
    await act(async () => {
      resolveFirst({
        ok: true,
        payload: {
          entry: {
            providerOverride: "openai",
            modelOverride: "gpt-5.4",
          },
        },
      });
      applied = await applying;
    });

    expect(state.request).toHaveBeenNthCalledWith(1, "sessions.patch", {
      key: "agent:main:aa:voice-first",
      model: "openai/gpt-5.4",
    });
    expect(state.request).toHaveBeenNthCalledWith(2, "sessions.patch", {
      key: "agent:main:aa:voice-first",
      model: "anthropic/claude-sonnet-4-6",
    });
    expect(applied).toEqual({ model: "anthropic/claude-sonnet-4-6" });
    expect(modelContext?.activeModel).toBe("anthropic/claude-sonnet-4-6");
    if (!applied) throw new Error("Latest pending model settings were not applied");
    context.confirmPendingSessionSettings(applied);
    expect(modelContext?.consumePendingSessionSettings()).toEqual({});
  });

  it("clears a prepared model when the picker returns to routed default mid-patch", async () => {
    let resolveFirst!: (value: unknown) => void;
    state.request
      .mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValueOnce({ ok: true, payload: { entry: {} } });

    render(
      <ChatModelProvider agentId="main">
        <Probe />
      </ChatModelProvider>,
    );
    const context = modelContext;
    if (!context) throw new Error("Chat model context did not mount");

    act(() => context.selectModel("openai/gpt-5.4"));
    let applying!: ReturnType<typeof context.applyPendingSessionSettings>;
    await act(async () => {
      applying = context.applyPendingSessionSettings("agent:main:aa:voice-first");
      await Promise.resolve();
    });
    act(() => context.selectModel(null));

    let applied: Awaited<typeof applying> = null;
    await act(async () => {
      resolveFirst({
        ok: true,
        payload: {
          entry: {
            providerOverride: "openai",
            modelOverride: "gpt-5.4",
          },
        },
      });
      applied = await applying;
    });

    expect(state.request).toHaveBeenNthCalledWith(2, "sessions.patch", {
      key: "agent:main:aa:voice-first",
      model: null,
    });
    expect(applied).toEqual({});
    expect(modelContext?.activeModel).toBeNull();
    expect(modelContext?.consumePendingSessionSettings()).toEqual({});
  });

  it("does not clear a model that failed before a newer default selection", async () => {
    let resolveFirst!: (value: unknown) => void;
    state.request.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveFirst = resolve;
      }),
    );

    render(
      <ChatModelProvider agentId="main">
        <Probe />
      </ChatModelProvider>,
    );
    const context = modelContext;
    if (!context) throw new Error("Chat model context did not mount");

    act(() => context.selectModel("openai/gpt-5.4"));
    let applying!: ReturnType<typeof context.applyPendingSessionSettings>;
    await act(async () => {
      applying = context.applyPendingSessionSettings("agent:main:aa:voice-first");
      await Promise.resolve();
    });
    act(() => context.selectModel(null));

    let applied: Awaited<typeof applying> = null;
    await act(async () => {
      resolveFirst({ ok: false, error: { message: "old selection failed" } });
      applied = await applying;
    });

    expect(state.request).toHaveBeenCalledTimes(1);
    expect(applied).toEqual({});
    expect(modelContext?.activeModel).toBeNull();
    expect(modelContext?.consumePendingSessionSettings()).toEqual({});
  });

  it("serialises live model patches and holds the send barrier through the latest choice", async () => {
    let resolveFirst!: (value: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    state.request
      .mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveSecond = resolve;
        }),
      );

    render(
      <ChatModelProvider agentId="main">
        <Probe liveSessionKey="agent:main:aa:live-model" />
      </ChatModelProvider>,
    );
    const context = modelContext;
    if (!context) throw new Error("Chat model context did not mount");

    act(() => context.selectModel("openai/gpt-5.4"));
    await act(async () => Promise.resolve());
    act(() => context.selectModel("anthropic/claude-sonnet-4-6"));
    await act(async () => Promise.resolve());

    expect(state.request).toHaveBeenCalledTimes(1);
    let barrierSettled = false;
    const barrier = context.awaitPendingSessionSettings().then((applied) => {
      barrierSettled = true;
      return applied;
    });
    await Promise.resolve();
    expect(barrierSettled).toBe(false);

    await act(async () => {
      resolveFirst({
        ok: true,
        payload: {
          entry: { providerOverride: "openai", modelOverride: "gpt-5.4" },
        },
      });
      await Promise.resolve();
    });
    expect(state.request).toHaveBeenNthCalledWith(2, "sessions.patch", {
      key: "agent:main:aa:live-model",
      model: "anthropic/claude-sonnet-4-6",
    });
    expect(barrierSettled).toBe(false);

    let applied = false;
    await act(async () => {
      resolveSecond({
        ok: true,
        payload: {
          entry: {
            providerOverride: "anthropic",
            modelOverride: "claude-sonnet-4-6",
          },
        },
      });
      applied = await barrier;
    });

    expect(applied).toBe(true);
    expect(modelContext?.activeModel).toBe("anthropic/claude-sonnet-4-6");
  });

  it("queues a live model change at the turn boundary instead of patching mid-run", async () => {
    const queueSessionSettings = vi.fn(() => true);
    const sessionKey = "agent:main:aa:queued-model-change";
    render(
      <ChatModelProvider agentId="main">
        <Probe liveSessionKey={sessionKey} queueSessionSettings={queueSessionSettings} />
      </ChatModelProvider>,
    );
    const context = modelContext;
    if (!context) throw new Error("Chat model context did not mount");

    act(() => {
      context.notifyRunState(true);
      context.selectModel("anthropic/claude-sonnet-4-6");
    });

    expect(queueSessionSettings).toHaveBeenCalledWith({
      model: "anthropic/claude-sonnet-4-6",
    });
    expect(state.request).not.toHaveBeenCalledWith("sessions.patch", expect.anything());
    expect(modelContext?.pendingApply).toBe(true);

    await act(async () => {
      await context.applyQueuedSessionSettings(sessionKey, {
        model: "anthropic/claude-sonnet-4-6",
      });
    });
    expect(state.request).toHaveBeenCalledWith("sessions.patch", {
      key: sessionKey,
      model: "anthropic/claude-sonnet-4-6",
    });
  });

  it("applies an idle live-chat model change immediately via sessions.patch instead of queueing", async () => {
    const queueSessionSettings = vi.fn(() => true);
    state.request.mockResolvedValueOnce({
      ok: true,
      payload: {
        entry: { providerOverride: "openai", modelOverride: "gpt-5.4" },
      },
    });
    render(
      <ChatModelProvider agentId="main">
        <Probe
          liveSessionKey="agent:main:aa:idle-immediate-model-change"
          queueSessionSettings={queueSessionSettings}
        />
      </ChatModelProvider>,
    );
    const context = modelContext;
    if (!context) throw new Error("Chat model context did not mount");

    await act(async () => {
      context.selectModel("openai/gpt-5.4");
      await Promise.resolve();
    });

    expect(queueSessionSettings).not.toHaveBeenCalled();
    expect(state.request).toHaveBeenCalledWith("sessions.patch", {
      key: "agent:main:aa:idle-immediate-model-change",
      model: "openai/gpt-5.4",
    });
    expect(modelContext?.pendingApply).toBe(false);
    expect(modelContext?.activeModel).toBe("openai/gpt-5.4");
  });

  it("adopts the selected model's inherited effort from the patch response", async () => {
    state.request.mockResolvedValueOnce({
      ok: true,
      payload: {
        entry: {
          providerOverride: "openai-codex",
          modelOverride: "gpt-5.6-sol",
        },
        resolved: {
          modelProvider: "openai-codex",
          model: "gpt-5.6-sol",
          thinkingLevel: "medium",
          thinkingLevelIsOverride: false,
        },
      },
    });

    render(
      <ChatModelProvider agentId="main">
        <Probe liveSessionKey="agent:main:aa:live-model" />
      </ChatModelProvider>,
    );
    const context = modelContext;
    if (!context) throw new Error("Chat model context did not mount");

    act(() => {
      context.restoreSettings({ thinkingLevel: "max", thinkingLevelIsOverride: false });
      context.selectModel("openai-codex/gpt-5.6-sol");
    });
    await act(async () => {
      await context.awaitPendingSessionSettings();
    });

    expect(modelContext?.activeEffort).toBe("medium");
    expect(modelContext?.activeEffortIsOverride).toBe(false);
  });

  it("does not let a model patch overwrite a newer explicit effort at the same level", async () => {
    let resolveModel!: (value: unknown) => void;
    let resolveEffort!: (value: unknown) => void;
    state.request
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveModel = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveEffort = resolve;
          }),
      );

    render(
      <ChatModelProvider agentId="main">
        <Probe liveSessionKey="agent:main:aa:live-model" />
      </ChatModelProvider>,
    );
    const context = modelContext;
    if (!context) throw new Error("Chat model context did not mount");

    act(() => {
      context.restoreSettings({ thinkingLevel: "max", thinkingLevelIsOverride: false });
      context.selectModel("openai-codex/gpt-5.6-sol");
    });
    await act(async () => Promise.resolve());
    act(() => context.selectEffort("max"));

    await act(async () => {
      resolveModel({
        ok: true,
        payload: {
          entry: {
            providerOverride: "openai-codex",
            modelOverride: "gpt-5.6-sol",
          },
          resolved: {
            thinkingLevel: "medium",
            thinkingLevelIsOverride: false,
          },
        },
      });
      await Promise.resolve();
    });

    expect(modelContext?.activeEffort).toBe("max");
    expect(modelContext?.activeEffortIsOverride).toBe(true);

    await act(async () => {
      resolveEffort({
        ok: true,
        payload: {
          entry: { thinkingLevel: "max" },
          resolved: { thinkingLevel: "max", thinkingLevelIsOverride: true },
        },
      });
      await context.awaitPendingSessionSettings();
    });
  });

  it("leaves model-fit refusal feedback to the durable transcript entry", async () => {
    const refusalMessage =
      "Can't switch to `openai/gpt-small`: this thread is ~180k tokens; that model's window is 128k.";
    state.request.mockResolvedValueOnce({
      ok: true,
      payload: {
        entry: {
          providerOverride: "anthropic",
          modelOverride: "claude-opus-4-8",
        },
        modelRefused: { message: refusalMessage },
      },
    });

    render(
      <ChatModelProvider agentId="main">
        <Probe liveSessionKey="agent:main:aa:live-model" />
      </ChatModelProvider>,
    );
    const context = modelContext;
    if (!context) throw new Error("Chat model context did not mount");

    act(() => {
      context.restoreModel("anthropic/claude-opus-4-8");
      context.selectModel("openai/gpt-small");
    });
    await act(async () => {
      await context.awaitPendingSessionSettings();
    });

    expect(modelContext?.activeModel).toBe("anthropic/claude-opus-4-8");
    expect(state.toastError).not.toHaveBeenCalled();
  });

  it("keeps an earlier live patch failure visible through later queued changes", async () => {
    state.request
      .mockRejectedValueOnce(new Error("runtime disconnected"))
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          entry: {
            providerOverride: "anthropic",
            modelOverride: "claude-opus-4-8",
            thinkingLevel: "high",
          },
        },
      });

    render(
      <ChatModelProvider agentId="main">
        <Probe liveSessionKey="agent:main:aa:live-model" />
      </ChatModelProvider>,
    );
    const context = modelContext;
    if (!context) throw new Error("Chat model context did not mount");

    act(() => {
      context.restoreModel("anthropic/claude-opus-4-8");
      context.selectModel("openai/gpt-5.4");
      context.selectEffort("high");
    });

    let applied = true;
    await act(async () => {
      applied = await context.awaitPendingSessionSettings();
    });

    expect(applied).toBe(false);
    expect(state.request).toHaveBeenCalledTimes(2);
    expect(modelContext?.activeModel).toBe("anthropic/claude-opus-4-8");
    expect(modelContext?.applyError).toBe("runtime disconnected");
    expect(state.toastError).toHaveBeenCalledWith("runtime disconnected");
    await expect(context.awaitPendingSessionSettings()).resolves.toBe(true);
  });
});

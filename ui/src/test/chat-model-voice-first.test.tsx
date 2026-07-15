import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    gateway: {
      status: "disconnected",
      request,
      on: vi.fn(() => vi.fn()),
      onStatus: vi.fn(() => vi.fn()),
    },
    request,
  };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));

import { ChatModelProvider, useChatModel } from "@/contexts/ChatModelContext";

let modelContext: ReturnType<typeof useChatModel> | null = null;

function Probe() {
  modelContext = useChatModel();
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
});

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
  type AppliedSessionSettingsSnapshot,
  ChatModelProvider,
  useChatModel,
  useChatModelChatStartedRef,
  useChatModelSessionSettingsAppliedRef,
  useChatModelSessionSettingsQueueRef,
  useChatModelSessionKeyRef,
  useChatModelSettingsWaitRef,
} from "@/contexts/ChatModelContext";

let modelContext: ReturnType<typeof useChatModel> | null = null;

function Probe({
  liveSessionKey,
  queueSessionSettings,
  settingsWait,
  onApplied,
}: {
  liveSessionKey?: string;
  queueSessionSettings?: (patch: Record<string, unknown>) => boolean | Promise<boolean>;
  /** What a settings change made now waits behind in the chat's queue. */
  settingsWait?: "settings" | "first-message";
  onApplied?: (applied: AppliedSessionSettingsSnapshot) => void;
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
  useChatModelSettingsWaitRef().current = () => settingsWait ?? null;
  useChatModelSessionSettingsAppliedRef().current = onApplied ?? null;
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

  it("writes no Fast mode to a chat whose first message went out on Auto, unless a model is picked after", () => {
    const queueSessionSettings = vi.fn(() => true);
    const startOnAuto = () => {
      render(
        <ChatModelProvider agentId="main">
          <Probe queueSessionSettings={queueSessionSettings} />
        </ChatModelProvider>,
      );
      const context = modelContext;
      if (!context) throw new Error("Chat model context did not mount");
      act(() => {
        context.selectFast(true);
        context.selectAuto();
      });
      return { context, sent: context.peekPendingSessionSettings() };
    };
    const key = "agent:main:aa:first-on-auto";

    const first = startOnAuto();
    expect(first.sent).toEqual({ autoModel: true });
    act(() => void first.context.consumePendingSessionSettings(first.sent, key, ["autoModel"]));
    expect(queueSessionSettings).not.toHaveBeenCalled();
    expect(modelContext?.activeFast).toBeNull();
    cleanup();

    const second = startOnAuto();
    act(() => second.context.selectModel("openai/gpt-5.4"));
    act(() => void second.context.consumePendingSessionSettings(second.sent, key, ["autoModel"]));
    expect(queueSessionSettings).toHaveBeenCalledWith(
      { model: "openai/gpt-5.4", thinkingLevel: null, fastMode: true, fastModeCostShown: true },
      key,
    );
  });

  it("takes Fast mode back off a prepared chat that moves to Auto mid-patch, and shows it off", async () => {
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

    act(() => {
      context.selectModel("openai/gpt-5.4");
      context.selectFast(true);
    });
    let applying!: ReturnType<typeof context.applyPendingSessionSettings>;
    await act(async () => {
      applying = context.applyPendingSessionSettings("agent:main:aa:voice-first");
      await Promise.resolve();
    });
    act(() => context.selectAuto());

    let applied: Awaited<typeof applying> = null;
    await act(async () => {
      resolveFirst({
        ok: true,
        payload: {
          entry: { providerOverride: "openai", modelOverride: "gpt-5.4", fastMode: true },
        },
      });
      applied = await applying;
    });

    expect(state.request).toHaveBeenNthCalledWith(1, "sessions.patch", {
      key: "agent:main:aa:voice-first",
      model: "openai/gpt-5.4",
      fastMode: true,
      fastModeCostShown: true,
    });
    expect(state.request).toHaveBeenNthCalledWith(2, "sessions.patch", {
      key: "agent:main:aa:voice-first",
      model: null,
      fastMode: null,
    });
    const settled = applied;
    if (!settled) throw new Error("Latest pending settings were not applied");
    act(() => context.confirmPendingSessionSettings(settled));
    expect(modelContext?.activeFast).toBeNull();
  });

  it("never writes a drafted Fast mode to a voice chat that starts on Auto, and shows it off", async () => {
    render(
      <ChatModelProvider agentId="main">
        <Probe />
      </ChatModelProvider>,
    );
    const context = modelContext;
    if (!context) throw new Error("Chat model context did not mount");

    act(() => {
      context.selectFast(true);
      context.selectAuto();
    });
    let applied: Awaited<ReturnType<typeof context.applyPendingSessionSettings>> = null;
    await act(async () => {
      applied = await context.applyPendingSessionSettings("agent:main:aa:voice-first");
    });

    expect(state.request).not.toHaveBeenCalledWith("sessions.patch", expect.anything());
    const settled = applied;
    if (!settled) throw new Error("Pending settings were not applied");
    act(() => context.confirmPendingSessionSettings(settled));
    expect(modelContext?.activeFast).toBeNull();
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

  describe("a pick that is still being saved", () => {
    const mount = () => {
      render(
        <ChatModelProvider agentId="main">
          <Probe liveSessionKey="agent:main:aa:held" />
        </ChatModelProvider>,
      );
      if (!modelContext) throw new Error("Chat model context did not mount");
      return modelContext;
    };

    it.each([true, false])("keeps a message back until it settles, and answers what it did (%s)", async (saved) => {
      const context = mount();
      let settle!: (value: boolean) => void;
      context.holdSendUntil(new Promise<boolean>((resolve) => { settle = resolve; }));
      const answers: boolean[] = [];
      const waiting = context.awaitPendingSessionSettings().then((ok) => answers.push(ok));
      await Promise.resolve();
      expect(answers).toEqual([]);
      settle(saved);
      await waiting;
      expect(answers).toEqual([saved]);
      // Settled: a message sent from now on has nothing to wait for.
      await expect(context.awaitPendingSessionSettings()).resolves.toBe(true);
    });

    it("waits for the newer of two picks", async () => {
      const context = mount();
      let settleNewer!: (value: boolean) => void;
      context.holdSendUntil(Promise.resolve(true));
      const answers: boolean[] = [];
      const waiting = context.awaitPendingSessionSettings().then((ok) => answers.push(ok));
      context.holdSendUntil(new Promise<boolean>((resolve) => { settleNewer = resolve; }));
      await act(async () => {});
      expect(answers).toEqual([]);
      settleNewer(true);
      await waiting;
      expect(answers).toEqual([true]);
    });

    it("stops one message, and not the next, when the chat's queue refuses the pool", async () => {
      const queue = vi.fn(async () => false);
      render(
        <ChatModelProvider agentId="main">
          <Probe liveSessionKey="agent:main:aa:held" queueSessionSettings={queue} settingsWait="settings" />
        </ChatModelProvider>,
      );
      const context = modelContext;
      if (!context) throw new Error("Chat model context did not mount");
      const answers: boolean[] = [];
      await act(async () => {
        context.holdSendUntil(context.selectPool("work"));
        answers.push(await context.awaitPendingSessionSettings());
        answers.push(await context.awaitPendingSessionSettings());
      });
      expect(queue).toHaveBeenCalledTimes(1);
      expect(answers).toEqual([false, true]);
    });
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

    // No session key: the change is for the chat on screen.
    expect(queueSessionSettings).toHaveBeenCalledWith({ model: "anthropic/claude-sonnet-4-6" }, undefined);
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

  it.each([
    ["off when the model is refused", ["poolId"], null, []],
    ["on when the model is stored", ["poolId", "model"], true, [{ fastMode: true, fastModeCostShown: true }]],
  ])("shows Fast turned on after a new chat's first message had left as %s", (_name, applied, shown, written) => {
    const queue = vi.fn((_patch: Record<string, unknown>) => true);
    render(
      <ChatModelProvider agentId="main">
        <Probe queueSessionSettings={queue} />
      </ChatModelProvider>,
    );
    const context = modelContext;
    if (!context) throw new Error("Chat model context did not mount");
    act(() => context.selectModel("openai/gpt-small"));
    const sent = context.peekPendingSessionSettings();
    act(() => context.selectFast(true));
    act(() => void context.consumePendingSessionSettings(sent, "agent:main:aa:first-refused", applied));
    expect(modelContext?.activeFast).toBe(shown);
    expect(queue.mock.calls.map(([patch]) => patch)).toEqual(written);
  });

  describe("Fast mode picked with a model that may be refused", () => {
    const LIVE = "agent:main:aa:live-model";
    const turnedOn = { fastMode: true, fastModeCostShown: true };
    const kept = { providerOverride: "anthropic", modelOverride: "claude-opus-4-8" };
    const refused = { ok: true, payload: { entry: kept, modelRefused: { message: "gpt-small is switched off for chat." } } };
    const patches = () => state.request.mock.calls.filter(([method]) => method === "sessions.patch").map(([, patch]) => patch);

    function openLive(
      queueSessionSettings?: (patch: Record<string, unknown>) => boolean,
      onApplied?: (applied: AppliedSessionSettingsSnapshot) => void,
    ) {
      render(
        <ChatModelProvider agentId="main">
          <Probe liveSessionKey={LIVE} queueSessionSettings={queueSessionSettings} onApplied={onApplied} />
        </ChatModelProvider>,
      );
      if (!modelContext) throw new Error("Chat model context did not mount");
      act(() => modelContext!.restoreModel("anthropic/claude-opus-4-8"));
      return modelContext;
    }

    it("goes in the model's own request, and shows off when the model is refused", async () => {
      state.request.mockResolvedValueOnce(refused);
      const context = openLive();
      act(() => context.selectModel("openai/gpt-small", null, true));
      expect(modelContext?.activeFast).toBe(true);
      await act(async () => void (await context.awaitPendingSessionSettings()));

      expect(patches()).toEqual([{ key: LIVE, model: "openai/gpt-small", ...turnedOn }]);
      expect(modelContext?.activeModel).toBe("anthropic/claude-opus-4-8");
      expect(modelContext?.activeFast).toBeNull();
    });

    it("is not sent when it was turned on while the refused model was still unanswered", async () => {
      state.request.mockResolvedValueOnce(refused);
      const context = openLive();
      act(() => {
        context.selectModel("openai/gpt-small");
        context.selectFast(true);
      });
      await act(async () => void (await context.awaitPendingSessionSettings()));

      expect(patches()).toEqual([{ key: LIVE, model: "openai/gpt-small" }]);
      expect(modelContext?.activeFast).toBeNull();
    });

    it("follows a model that was accepted", async () => {
      state.request.mockResolvedValueOnce({
        ok: true,
        payload: { entry: { providerOverride: "openai", modelOverride: "gpt-5.4" } },
      });
      state.request.mockResolvedValueOnce({
        ok: true,
        payload: { entry: { providerOverride: "openai", modelOverride: "gpt-5.4", fastMode: true } },
      });
      const context = openLive();
      act(() => {
        context.selectModel("openai/gpt-5.4");
        context.selectFast(true);
      });
      await act(async () => void (await context.awaitPendingSessionSettings()));

      expect(patches()).toEqual([
        { key: LIVE, model: "openai/gpt-5.4" },
        { key: LIVE, ...turnedOn },
      ]);
      expect(modelContext?.activeFast).toBe(true);
    });

    it("waits in one change while a reply runs, and shows what the chat has once that went in", async () => {
      const queue = vi.fn(() => true);
      const onApplied = vi.fn();
      const context = openLive(queue, onApplied);
      act(() => context.notifyRunState(true));
      act(() => context.selectModel("openai/gpt-small", null, true));
      expect(queue).toHaveBeenCalledTimes(1);
      expect(queue).toHaveBeenCalledWith({ model: "openai/gpt-small", ...turnedOn }, undefined);
      expect(modelContext?.activeFast).toBe(true);

      state.request.mockResolvedValue({ ok: true, payload: { fastMode: null } });
      await act(async () => context.confirmQueuedSettings());
      expect(state.request).toHaveBeenCalledWith("chat.activity", { sessionKey: LIVE });
      // No setting stays null, for the chat hook too. It never becomes a saved "off".
      expect(modelContext?.activeFast).toBeNull();
      expect(onApplied).toHaveBeenLastCalledWith({ fastMode: null });
    });

    it("stays on screen when the chat's answer doesn't name Fast at all", async () => {
      const onApplied = vi.fn();
      const context = openLive(() => true, onApplied);
      act(() => context.notifyRunState(true));
      act(() => context.selectModel("openai/gpt-small", null, true));
      state.request.mockResolvedValue({ ok: true, payload: {} });
      await act(async () => context.confirmQueuedSettings());
      expect(state.request).toHaveBeenCalledWith("chat.activity", { sessionKey: LIVE });
      expect(modelContext?.activeFast).toBe(true);
      expect(onApplied).not.toHaveBeenCalled();
    });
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

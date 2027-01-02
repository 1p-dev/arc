/** @vitest-environment jsdom */

import { act, cleanup, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  applyPendingSessionSettings: vi.fn(),
  confirmPendingSessionSettings: vi.fn(),
  callbacks: null as null | {
    onConnected?: () => void;
    onDisconnected?: () => void;
    onError?: (message: string, code?: string, details?: Record<string, unknown>) => void;
    onUserTranscript?: (data: { text?: string; accepted?: boolean }) => void;
    onUserStartedSpeaking?: () => void;
    onBotStartedSpeaking?: () => void;
    onBotStoppedSpeaking?: () => void;
  },
  connect: vi.fn(),
  disconnect: vi.fn(),
  enableMic: vi.fn(),
  endPreparedVoiceSession: vi.fn(),
  endVoiceBotSession: vi.fn(),
  gateway: { request: vi.fn() },
  prepareVoiceSession: vi.fn(),
  primeVoiceSession: vi.fn(),
  refreshCredentials: vi.fn(),
  reportVoiceEvent: vi.fn(),
  resumeReply: vi.fn(),
  startPreparedVoiceBotSession: vi.fn(),
  toastError: vi.fn(),
  voiceSend: vi.fn(),
  connectionsOptions: undefined as undefined | { sessionKey?: string; agentId?: string; poolId?: string },
  poolDraft: null as null | { poolId: string; coversChildren: boolean },
}));

vi.mock("sonner", () => ({ toast: { error: state.toastError } }));

vi.mock("@/components/voice/wsClient", () => ({
  WebSocketVoiceClient: class WebSocketVoiceClient {
    constructor(callbacks: typeof state.callbacks) {
      state.callbacks = callbacks;
    }

    async connect(url: string) {
      await state.connect(url);
      state.callbacks?.onConnected?.();
    }

    async disconnect() {
      await state.disconnect();
      state.callbacks?.onDisconnected?.();
    }

    enableMic(enabled: boolean) {
      state.enableMic(enabled);
    }
    sendReconnectNotice() {}
    sendInterruptedTextContext() {}
    sendResumeReply(heard: string) {
      state.resumeReply(heard);
    }
  },
}));

vi.mock("@/contexts/VoiceSettingsContext", () => ({
  useVoiceSettings: () => ({
    settings: {
      agentId: "main",
      sttProvider: "elevenlabs",
      sttModel: "scribe_v2_realtime",
      sttLanguage: "en",
      ttsProvider: "elevenlabs",
      ttsModel: "eleven_flash_v2_5",
      ttsVoiceId: "voice-1",
      ttsInstructions: "",
      ttsSpeed: 1,
    },
  }),
}));

vi.mock("@/contexts/VoiceSendContext", () => ({
  useVoiceSendRef: () => ({ current: state.voiceSend }),
}));

vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => ({
    applyPendingSessionSettings: state.applyPendingSessionSettings,
    confirmPendingSessionSettings: state.confirmPendingSessionSettings,
    poolDraft: state.poolDraft,
  }),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/hooks/useVoiceConnections", () => ({
  useVoiceConnections: (options?: { sessionKey?: string; agentId?: string; poolId?: string }) => {
    state.connectionsOptions = options;
    return { ready: true, refresh: state.refreshCredentials };
  },
}));
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/gateway/voiceGatewayApi", () => ({
  endPreparedVoiceSession: state.endPreparedVoiceSession,
  prepareVoiceSession: state.prepareVoiceSession,
  primeVoiceSession: state.primeVoiceSession,
  reportVoiceEvent: state.reportVoiceEvent,
}));
vi.mock("@/gateway/voiceBotApi", () => ({
  buildVoiceBotWsUrl: (_base: string, path: string) => `wss://voice.example${path}`,
  endVoiceBotSession: state.endVoiceBotSession,
  startPreparedVoiceBotSession: state.startPreparedVoiceBotSession,
}));

import VoiceOrb from "@/components/voice/VoiceOrb";
import { VoiceRefusalError } from "@/gateway/voiceRefusal";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function renderOrb(
  onDisconnected = vi.fn(),
  sessionKey: string | null = "agent:main:aa:voice-lifecycle",
  agentId = "main",
) {
  const view = render(
    <MemoryRouter>
      <VoiceOrb
        autoStart
        statusRight
        agentId={agentId}
        sessionKey={sessionKey ?? undefined}
        onDisconnected={onDisconnected}
      />
    </MemoryRouter>,
  );
  return { ...view, onDisconnected };
}

describe("VoiceOrb call finalisation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.poolDraft = null;
    state.applyPendingSessionSettings.mockResolvedValue({ model: "openai/gpt-5.4" });
    state.callbacks = null;
    state.connect.mockResolvedValue(undefined);
    state.disconnect.mockResolvedValue(undefined);
    state.endPreparedVoiceSession.mockResolvedValue(undefined);
    state.endVoiceBotSession.mockResolvedValue(undefined);
    state.primeVoiceSession.mockResolvedValue(undefined);
    state.refreshCredentials.mockResolvedValue([{ provider: "elevenlabs", connected: true }]);
    state.gateway.request.mockResolvedValue({
      ok: true,
      payload: { config: { ttsProvider: "elevenlabs", ttsVoiceId: "voice-1" } },
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("places compact call controls beside the orb", async () => {
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-mobile",
      callId: "call-mobile",
      instanceId: "attempt-mobile",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-session-mobile",
      sessionKey: "agent:main:aa:voice-mobile",
      callId: "call-mobile",
      wsUrl: "/ws/voice-session-mobile",
    });

    const view = render(
      <MemoryRouter>
        <VoiceOrb
          size={140}
          autoStart
          statusRight
          controlsBeside
          agentId="main"
          sessionKey="agent:main:aa:voice-mobile"
        />
      </MemoryRouter>,
    );

    const controls = await view.findByRole("group", { name: "Call controls" });
    expect(controls).toHaveAttribute("data-layout", "beside");
    expect(controls).toHaveStyle({
      position: "absolute",
      height: "140px",
      justifyContent: "space-between",
      transform: "translateX(-50%)",
    });
    await waitFor(() => {
      expect(view.getByRole("button", { name: "Mute microphone" })).toBeInTheDocument();
    });
    expect(within(controls).getByRole("button", { name: "End voice call" })).toBeInTheDocument();
  });

  it("ends a gateway-prepared call when the voice-bot URL is missing", async () => {
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-missing-url",
      instanceId: "attempt-missing-url",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    const { onDisconnected } = renderOrb();

    await waitFor(() => {
      expect(state.endPreparedVoiceSession).toHaveBeenCalledWith(state.gateway, {
        sessionKey: "agent:main:aa:voice-lifecycle",
        callId: "call-missing-url",
        instanceId: "attempt-missing-url",
        startFailure: "Runtime did not return a voice-bot URL. Set VOICE_BOT_PUBLIC_URL on the runtime.",
      });
    });
    expect(state.startPreparedVoiceBotSession).not.toHaveBeenCalled();
    expect(onDisconnected).toHaveBeenCalledTimes(1);
  });

  // #903: the start's reason used to live only in the orb, which closes with
  // the call, or came back as a chat message in the operator's name.
  it("has the runtime record a failed start in the chat, not a message in the operator's name", async () => {
    const onSetupNeeded = vi.fn();
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-start-failed",
      instanceId: "attempt-start-failed",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    const reason = "The runtime cannot reach the voice bot (ECONNREFUSED).";
    state.startPreparedVoiceBotSession.mockRejectedValue(new Error(reason));
    const onSessionCreated = vi.fn();
    const onDisconnected = vi.fn();
    render(
      <MemoryRouter>
        <VoiceOrb
          autoStart
          statusRight
          agentId="main"
          sessionKey="agent:main:aa:voice-lifecycle"
          onDisconnected={onDisconnected}
          onSessionCreated={onSessionCreated}
          onSetupNeeded={onSetupNeeded}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(onDisconnected).toHaveBeenCalledTimes(1));
    expect(state.endPreparedVoiceSession).toHaveBeenCalledWith(state.gateway, {
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-start-failed",
      instanceId: "attempt-start-failed",
      startFailure: reason,
    });
    expect(state.voiceSend).not.toHaveBeenCalled();
    // The chat's own entry says why, so no card says it again.
    expect(onSetupNeeded).not.toHaveBeenCalled();
    // The chat is already on screen: nothing to hand over.
    expect(onSessionCreated).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
  });

  it("shows the new chat a failed start was recorded in", async () => {
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:voice:call-new-failed",
      callId: "call-new-failed",
      instanceId: "attempt-new-failed",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockRejectedValue(new Error("The voice bot did not respond in time."));
    const onSessionCreated = vi.fn();
    const onDisconnected = vi.fn();
    render(
      <MemoryRouter>
        <VoiceOrb
          autoStart
          statusRight
          agentId="main"
          onDisconnected={onDisconnected}
          onSessionCreated={onSessionCreated}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(onDisconnected).toHaveBeenCalledTimes(1));
    expect(state.endPreparedVoiceSession).toHaveBeenCalledWith(
      state.gateway,
      expect.objectContaining({ startFailure: "The voice bot did not respond in time." }),
    );
    expect(onSessionCreated).toHaveBeenCalledWith("agent:main:voice:call-new-failed");
    expect(state.voiceSend).not.toHaveBeenCalled();
  });

  it("hands on why the runtime refused to prepare a call, and ends none", async () => {
    const reason = "A phone call is live in this chat. Start a voice call here once it has ended.";
    state.prepareVoiceSession.mockRejectedValue(new VoiceRefusalError(reason));
    const onDisconnected = vi.fn();
    const onSetupNeeded = vi.fn();
    render(
      <MemoryRouter>
        <VoiceOrb
          autoStart
          statusRight
          agentId="main"
          sessionKey="agent:main:aa:voice-lifecycle"
          onDisconnected={onDisconnected}
          onSetupNeeded={onSetupNeeded}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(onDisconnected).toHaveBeenCalledTimes(1));
    expect(onSetupNeeded.mock.calls).toEqual([[{ kind: "refused", reason }]]);
    expect(state.endPreparedVoiceSession).not.toHaveBeenCalled();
    expect(state.endVoiceBotSession).not.toHaveBeenCalled();
    expect(state.startPreparedVoiceBotSession).not.toHaveBeenCalled();
  });

  it("hands on no words of an error that isn't the runtime's, and logs it", async () => {
    const lost = new Error("Connection lost");
    state.prepareVoiceSession.mockRejectedValue(lost);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const onSetupNeeded = vi.fn();
    render(
      <MemoryRouter>
        <VoiceOrb
          autoStart
          statusRight
          agentId="main"
          sessionKey="agent:main:aa:voice-lifecycle"
          onSetupNeeded={onSetupNeeded}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(onSetupNeeded.mock.calls).toEqual([[{ kind: "refused" }]]));
    expect(warn).toHaveBeenCalledWith(expect.any(String), lost);
  });

  it("records a refused microphone in the chat, where the call already is, and raises no card", async () => {
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-no-mic",
      instanceId: "attempt-no-mic",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-session-no-mic",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-no-mic",
      wsUrl: "/ws/voice-session-no-mic",
    });
    state.connect.mockRejectedValue(new DOMException("Permission denied", "NotAllowedError"));
    const onDisconnected = vi.fn();
    const onSetupNeeded = vi.fn();
    render(
      <MemoryRouter>
        <VoiceOrb
          autoStart
          statusRight
          agentId="main"
          sessionKey="agent:main:aa:voice-lifecycle"
          onDisconnected={onDisconnected}
          onSetupNeeded={onSetupNeeded}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(onDisconnected).toHaveBeenCalled());
    expect(state.endPreparedVoiceSession).toHaveBeenCalledWith(
      state.gateway,
      expect.objectContaining({ callId: "call-no-mic", startFailure: expect.stringContaining("Permission denied") }),
    );
    expect(onSetupNeeded).not.toHaveBeenCalled();
  });

  it("asks the runtime to start the call on the voice bot, naming only the call", async () => {
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-runtime-start",
      instanceId: "attempt-runtime-start",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-session-runtime-start",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-runtime-start",
      wsUrl: "/ws/voice-session-runtime-start",
    });
    renderOrb();

    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));
    expect(state.startPreparedVoiceBotSession).toHaveBeenCalledWith(state.gateway, {
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-runtime-start",
      instanceId: "attempt-runtime-start",
      resumed: false,
    });
    expect(state.connect).toHaveBeenCalledWith("wss://voice.example/ws/voice-session-runtime-start");
  });

  it("finalises once before reporting a terminal error, independently of transient debounce", async () => {
    const gatewayEnd = deferred<void>();
    state.endPreparedVoiceSession.mockReturnValue(gatewayEnd.promise);
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-terminal",
      instanceId: "attempt-terminal",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "openai", ttsProvider: "openai", ttsVoiceId: "marin" },
    });
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-session-terminal",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-terminal",
      // Exercise the UI fallback to the gateway-issued instance ID.
      wsUrl: "/ws/voice-session-terminal",
    });
    const { onDisconnected } = renderOrb(vi.fn(), "agent:main:aa:voice-lifecycle", "support-agent");
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));

    act(() => {
      state.callbacks?.onError?.("Temporary speech delay", "voice_transient", { terminal: false });
      state.callbacks?.onError?.(
        "OpenAI rejected the saved voice key.",
        "voice_provider_auth",
        { terminal: true, provider: "openai", guidance: "Reconnect the key." },
      );
      state.callbacks?.onError?.(
        "OpenAI rejected the saved voice key.",
        "voice_provider_auth",
        { terminal: true, provider: "openai", guidance: "Reconnect the key." },
      );
    });

    await waitFor(() => expect(state.endPreparedVoiceSession).toHaveBeenCalledTimes(1));
    expect(state.endVoiceBotSession).toHaveBeenCalledTimes(1);
    expect(state.endPreparedVoiceSession).toHaveBeenCalledWith(state.gateway, {
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-terminal",
      instanceId: "attempt-terminal",
    });
    expect(state.endVoiceBotSession).toHaveBeenCalledWith(state.gateway, {
      sessionId: "voice-session-terminal",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-terminal",
      instanceId: "attempt-terminal",
    });
    expect(state.reportVoiceEvent).toHaveBeenCalledTimes(1);
    expect(state.voiceSend).not.toHaveBeenCalled();

    gatewayEnd.resolve();

    await waitFor(() => expect(state.reportVoiceEvent).toHaveBeenCalledTimes(2), { timeout: 2_000 });
    expect(state.reportVoiceEvent.mock.calls[1][1]).toMatchObject({
      event: "error",
      text: "Voice call ended: OpenAI rejected the saved voice key. Reconnect the key.",
      data: { terminal: true, provider: "openai", agentId: "support-agent" },
    });
    expect(state.prepareVoiceSession).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onDisconnected).toHaveBeenCalledTimes(1));
    // 2026-11-16: the call used to send "Fix voice calling" itself, shown as the operator's turn. Only the notice's
    // button sends it now (system-notice-visibility.test.tsx).
    expect(state.voiceSend).not.toHaveBeenCalled();
  });

  // 2026-11-16: nothing appears in the chat as the operator's words unless they wrote or clicked them. A tap on Voice
  // call that finds something missing tells the thread (a card with its own button), and sends no chat message.
  it.each([
    {
      name: "no voice provider is connected",
      arrange: () => state.refreshCredentials.mockResolvedValue([{ provider: "elevenlabs", connected: false }]),
      need: { kind: "connect", agentId: "support-agent" },
    },
    {
      name: "voice is connected but none of it is in the chat's pool",
      arrange: () =>
        state.refreshCredentials.mockResolvedValue([
          { provider: "elevenlabs", connected: false, reason: "not-in-pool", message: "seam sentence", poolName: "G1" },
          { provider: "openai", connected: false, reason: "not-in-pool", message: "seam sentence", poolName: "G1" },
        ]),
      need: { kind: "pool", agentId: "support-agent", poolName: "G1" },
    },
    {
      name: "an outsider's chat pool has no voice (no pool name sent)",
      arrange: () =>
        state.refreshCredentials.mockResolvedValue([
          { provider: "elevenlabs", connected: false, reason: "not-in-pool", message: "This isn't in this chat's account pool." },
        ]),
      need: { kind: "pool", agentId: "support-agent" },
    },
    {
      name: "the agent has no voice",
      arrange: () => state.gateway.request.mockResolvedValue({ ok: true, payload: { config: {} } }),
      need: { kind: "voice", agentId: "support-agent" },
    },
    {
      name: "the agent has its own voice turned on but none chosen",
      arrange: () =>
        state.gateway.request.mockResolvedValue({
          ok: true,
          payload: { config: { ttsProvider: "elevenlabs" }, ownVoice: true },
        }),
      need: { kind: "voice", agentId: "support-agent" },
    },
  ])("shows a setup card and sends nothing when $name", async ({ arrange, need }) => {
    arrange();
    const onSetupNeeded = vi.fn();
    const onDisconnected = vi.fn();
    render(
      <MemoryRouter>
        <VoiceOrb
          autoStart
          statusRight
          agentId="support-agent"
          sessionKey="agent:support-agent:aa:voice-setup"
          onDisconnected={onDisconnected}
          onSetupNeeded={onSetupNeeded}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(onSetupNeeded).toHaveBeenCalledWith(need));
    await waitFor(() => expect(onDisconnected).toHaveBeenCalled());
    expect(onSetupNeeded).toHaveBeenCalledTimes(1);
    // The check is read for this chat's pool, as the call's start reads it.
    expect(state.connectionsOptions).toEqual({ sessionKey: "agent:support-agent:aa:voice-setup" });
    expect(state.voiceSend).not.toHaveBeenCalled();
    expect(state.prepareVoiceSession).not.toHaveBeenCalled();
  });

  it("lets the call start run and hands on its reason when a voice account in the pool is resting", async () => {
    const restingMsg = "OpenAI has no account that can serve right now.";
    state.refreshCredentials.mockResolvedValue([
      { provider: "elevenlabs", connected: false, reason: "not-in-pool", message: "seam sentence", poolName: "G1" },
      { provider: "openai", connected: false, reason: "unavailable", message: restingMsg },
    ]);
    state.prepareVoiceSession.mockRejectedValueOnce(new VoiceRefusalError(restingMsg));
    const onSetupNeeded = vi.fn();

    render(
      <MemoryRouter>
        <VoiceOrb
          size={140}
          autoStart
          agentId="support-agent"
          sessionKey="agent:support-agent:aa:voice-resting"
          onSetupNeeded={onSetupNeeded}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(onSetupNeeded).toHaveBeenCalledTimes(1));
    expect(state.prepareVoiceSession).toHaveBeenCalledTimes(1);
    expect(onSetupNeeded).toHaveBeenCalledWith({ kind: "refused", reason: restingMsg });
  });

  // 2026-11-16: "Follow the voice lists" deletes the agent's voice id on purpose (runtime/src/voice/own-voice.ts), so a
  // missing id alone is not "no voice". The gateway's resolver picks from the Live calls list.
  it("starts the call with no setup card when the agent follows the voice lists", async () => {
    state.gateway.request.mockResolvedValue({ ok: true, payload: { config: {}, ownVoice: false } });
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:support-agent:aa:voice-lists",
      callId: "call-lists",
      instanceId: "attempt-lists",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "xai", ttsProvider: "xai" },
    });
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-session-lists",
      sessionKey: "agent:support-agent:aa:voice-lists",
      callId: "call-lists",
      wsUrl: "/ws/voice-session-lists",
    });
    const onSetupNeeded = vi.fn();
    render(
      <MemoryRouter>
        <VoiceOrb
          autoStart
          statusRight
          agentId="support-agent"
          sessionKey="agent:support-agent:aa:voice-lists"
          onSetupNeeded={onSetupNeeded}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(state.prepareVoiceSession).toHaveBeenCalledTimes(1));
    expect(onSetupNeeded).not.toHaveBeenCalled();
  });

  it("asks the gateway to resume a reply a drop cut off, and sends no chat message", async () => {
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-resume",
      callId: "call-resume",
      instanceId: "attempt-resume",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-session-resume",
      sessionKey: "agent:main:aa:voice-resume",
      callId: "call-resume",
      wsUrl: "/ws/voice-session-resume",
    });
    renderOrb(vi.fn(), "agent:main:aa:voice-resume");
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));

    act(() => state.callbacks?.onBotStartedSpeaking?.());
    act(() => state.callbacks?.onDisconnected?.());

    await waitFor(() =>
      expect(state.reportVoiceEvent).toHaveBeenCalledWith(
        state.gateway,
        expect.objectContaining({ event: "reconnected", resume: true }),
      ),
    );
    const report = state.reportVoiceEvent.mock.calls.find((call) => call[1]?.event === "reconnected")?.[1];
    expect(report).toMatchObject({
      sessionKey: "agent:main:aa:voice-resume",
      resume: true,
      callId: "call-resume",
      instanceId: "attempt-resume",
      data: { mode: "bot-speaking" },
    });
    // The voice-bot is asked to say the rest out loud.
    expect(state.resumeReply).toHaveBeenCalledTimes(1);
    expect(state.voiceSend).not.toHaveBeenCalled();
  });

  it("asks for no resume when the drop came between turns", async () => {
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-idle-drop",
      callId: "call-idle-drop",
      instanceId: "attempt-idle-drop",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-session-idle-drop",
      sessionKey: "agent:main:aa:voice-idle-drop",
      callId: "call-idle-drop",
      wsUrl: "/ws/voice-session-idle-drop",
    });
    renderOrb(vi.fn(), "agent:main:aa:voice-idle-drop");
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));

    act(() => state.callbacks?.onDisconnected?.());

    await waitFor(() =>
      expect(state.reportVoiceEvent).toHaveBeenCalledWith(
        state.gateway,
        expect.objectContaining({ event: "reconnected" }),
      ),
    );
    const report = state.reportVoiceEvent.mock.calls.find((call) => call[1]?.event === "reconnected")?.[1];
    expect(report?.resume).toBeUndefined();
    expect(state.resumeReply).not.toHaveBeenCalled();
    expect(state.voiceSend).not.toHaveBeenCalled();
  });

  it("cleans a prepared session that arrives after unmount", async () => {
    const preparation = deferred<{
      sessionId: string;
      sessionKey: string;
      callId: string;
      instanceId: string;
      voiceBotUrl: string;
      session: Record<string, string>;
    }>();
    state.prepareVoiceSession.mockReturnValue(preparation.promise);
    const { unmount } = renderOrb();
    await waitFor(() => expect(state.prepareVoiceSession).toHaveBeenCalledTimes(1));

    unmount();
    preparation.resolve({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-late-prepare",
      instanceId: "attempt-late-prepare",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });

    await waitFor(() => {
      expect(state.endPreparedVoiceSession).toHaveBeenCalledWith(state.gateway, {
        sessionKey: "agent:main:aa:voice-lifecycle",
        callId: "call-late-prepare",
        instanceId: "attempt-late-prepare",
      });
    });
    expect(state.startPreparedVoiceBotSession).not.toHaveBeenCalled();
  });

  it("cleans a voice-bot session that arrives after unmount", async () => {
    const voiceBotStart = deferred<{
      sessionId: string;
      sessionKey: string;
      callId: string;
      wsUrl: string;
    }>();
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-late-start",
      instanceId: "attempt-late-start",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockReturnValue(voiceBotStart.promise);
    const { unmount } = renderOrb();
    await waitFor(() => expect(state.startPreparedVoiceBotSession).toHaveBeenCalledTimes(1));

    unmount();
    voiceBotStart.resolve({
      sessionId: "voice-session-late",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-late-start",
      wsUrl: "/ws/voice-session-late",
    });

    await waitFor(() => {
      expect(state.endVoiceBotSession).toHaveBeenCalledWith(state.gateway, {
        sessionId: "voice-session-late",
        sessionKey: "agent:main:aa:voice-lifecycle",
        callId: "call-late-start",
        instanceId: "attempt-late-start",
      });
    });
    expect(state.connect).not.toHaveBeenCalled();
  });

  it("ignores a connection that completes after unmount and ends its session", async () => {
    const connection = deferred<void>();
    state.connect.mockReturnValue(connection.promise);
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-late-connect",
      instanceId: "attempt-late-connect",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-session-late-connect",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-late-connect",
      wsUrl: "/ws/voice-session-late-connect",
    });
    const { unmount } = renderOrb();
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));

    unmount();
    connection.resolve();

    await waitFor(() => expect(state.endPreparedVoiceSession).toHaveBeenCalled());
    expect(state.endVoiceBotSession).toHaveBeenCalledWith(state.gateway, {
      sessionId: "voice-session-late-connect",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-late-connect",
      instanceId: "attempt-late-connect",
    });
  });

  // Each tap shows the setup card again (the thread replaces it); none sends a chat message (2026-11-16).
  it("blocks every start while credentials are missing, and only reports what is missing", async () => {
    state.refreshCredentials.mockResolvedValue([]);
    const onSetupNeeded = vi.fn();
    const view = render(
      <MemoryRouter>
        <VoiceOrb
          autoStart
          statusRight
          agentId="main"
          sessionKey="agent:main:aa:voice-lifecycle"
          onSetupNeeded={onSetupNeeded}
        />
      </MemoryRouter>,
    );
    await waitFor(() => expect(state.refreshCredentials).toHaveBeenCalledTimes(1));

    view.rerender(
      <MemoryRouter>
        <VoiceOrb
          autoStart={false}
          statusRight
          agentId="main"
          sessionKey="agent:main:aa:voice-lifecycle"
          onSetupNeeded={onSetupNeeded}
        />
      </MemoryRouter>,
    );
    await act(async () => undefined);
    view.rerender(
      <MemoryRouter>
        <VoiceOrb
          autoStart
          statusRight
          agentId="main"
          sessionKey="agent:main:aa:voice-lifecycle"
          onSetupNeeded={onSetupNeeded}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(state.refreshCredentials).toHaveBeenCalledTimes(2));
    expect(state.prepareVoiceSession).not.toHaveBeenCalled();
    expect(onSetupNeeded).toHaveBeenCalledTimes(2);
    expect(onSetupNeeded).toHaveBeenCalledWith({ kind: "connect", agentId: "main" });
    expect(state.voiceSend).not.toHaveBeenCalled();
  });

  it("ends an active runtime session when the orb unmounts", async () => {
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-unmount",
      instanceId: "attempt-unmount",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-session-unmount",
      sessionKey: "agent:main:aa:voice-lifecycle",
      callId: "call-unmount",
      wsUrl: "/ws/voice-session-unmount",
    });
    const { unmount } = renderOrb();
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));

    unmount();

    await waitFor(() => expect(state.endPreparedVoiceSession).toHaveBeenCalledTimes(1));
    expect(state.endVoiceBotSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a new chat's call carries the pool picked for it", null, "g1"],
    ["an existing chat's call names only the chat", "agent:main:aa:voice-lifecycle", undefined],
  ])("%s, in the button's check and in the start", async (_case, sessionKey, poolId) => {
    state.poolDraft = { poolId: "g1", coversChildren: true };
    state.prepareVoiceSession.mockRejectedValue(new Error("stop here"));

    renderOrb(vi.fn(), sessionKey);

    await waitFor(() => expect(state.prepareVoiceSession).toHaveBeenCalledTimes(1));
    expect(state.prepareVoiceSession.mock.calls[0][1].poolId).toBe(poolId);
    expect(state.connectionsOptions?.poolId).toBe(poolId);
    expect(state.connectionsOptions?.sessionKey).toBe(sessionKey ?? undefined);
  });

  it("applies a new chat's selected model before the first voice turn", async () => {
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-first",
      callId: "call-voice-first",
      instanceId: "attempt-voice-first",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-session-first",
      sessionKey: "agent:main:aa:voice-first",
      callId: "call-voice-first",
      wsUrl: "/ws/voice-session-first",
    });

    renderOrb(vi.fn(), null);

    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));
    expect(state.applyPendingSessionSettings).toHaveBeenCalledWith(
      "agent:main:aa:voice-first",
    );
    expect(state.applyPendingSessionSettings.mock.invocationCallOrder[0]).toBeLessThan(
      state.primeVoiceSession.mock.invocationCallOrder[0],
    );
    expect(state.primeVoiceSession.mock.invocationCallOrder[0]).toBeLessThan(
      state.startPreparedVoiceBotSession.mock.invocationCallOrder[0],
    );
    expect(state.primeVoiceSession).toHaveBeenCalledWith(state.gateway, {
      sessionKey: "agent:main:aa:voice-first",
      callId: "call-voice-first",
      instanceId: "attempt-voice-first",
    });
    expect(state.applyPendingSessionSettings).toHaveBeenNthCalledWith(
      2,
      "agent:main:aa:voice-first",
      { model: "openai/gpt-5.4" },
    );
    expect(state.connect.mock.invocationCallOrder[0]).toBeLessThan(
      state.applyPendingSessionSettings.mock.invocationCallOrder[1],
    );
    expect(state.confirmPendingSessionSettings).toHaveBeenCalledWith({
      model: "openai/gpt-5.4",
    });
    expect(state.applyPendingSessionSettings.mock.invocationCallOrder[1]).toBeLessThan(
      state.confirmPendingSessionSettings.mock.invocationCallOrder[0],
    );
    expect(state.enableMic.mock.calls).toEqual([[false], [true]]);
    expect(state.prepareVoiceSession.mock.calls[0][1]).not.toHaveProperty(
      "voiceModelProvider",
    );
    expect(state.prepareVoiceSession.mock.calls[0][1]).not.toHaveProperty("voiceModel");
    expect(state.prepareVoiceSession.mock.calls[0][1]).toHaveProperty("deferPrime", true);
  });

  it("starts an existing chat's voice bot without waiting for the agent prime", async () => {
    const prime = deferred<void>();
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-existing",
      callId: "call-voice-existing",
      instanceId: "attempt-voice-existing",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.primeVoiceSession.mockReturnValue(prime.promise);
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-session-existing",
      sessionKey: "agent:main:aa:voice-existing",
      callId: "call-voice-existing",
      wsUrl: "/ws/voice-session-existing",
    });

    renderOrb(vi.fn(), "agent:main:aa:voice-existing");

    await waitFor(() => expect(state.primeVoiceSession).toHaveBeenCalledTimes(1));
    expect(state.applyPendingSessionSettings).not.toHaveBeenCalled();
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));
    expect(state.startPreparedVoiceBotSession).toHaveBeenCalledTimes(1);
    expect(state.prepareVoiceSession.mock.calls[0][1]).toHaveProperty("deferPrime", true);
    expect(state.primeVoiceSession).toHaveBeenCalledWith(state.gateway, {
      sessionKey: "agent:main:aa:voice-existing",
      callId: "call-voice-existing",
      instanceId: "attempt-voice-existing",
    });

    prime.resolve(undefined);
    expect(state.primeVoiceSession.mock.invocationCallOrder[0]).toBeLessThan(
      state.startPreparedVoiceBotSession.mock.invocationCallOrder[0],
    );
  });

  it("reports continuous response activity until spoken playback finishes", async () => {
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-activity",
      callId: "call-voice-activity",
      instanceId: "attempt-voice-activity",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-session-activity",
      sessionKey: "agent:main:aa:voice-activity",
      callId: "call-voice-activity",
      wsUrl: "/ws/voice-session-activity",
    });
    const onResponseActivityChange = vi.fn();

    render(
      <MemoryRouter>
        <VoiceOrb
          autoStart
          statusRight
          agentId="main"
          sessionKey="agent:main:aa:voice-activity"
          onResponseActivityChange={onResponseActivityChange}
        />
      </MemoryRouter>,
    );
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));

    act(() => {
      state.callbacks?.onUserTranscript?.({ text: "Can you help?", accepted: true });
      state.callbacks?.onBotStartedSpeaking?.();
    });
    expect(onResponseActivityChange.mock.calls).toEqual([[true]]);

    act(() => state.callbacks?.onBotStoppedSpeaking?.());
    expect(onResponseActivityChange.mock.calls).toEqual([[true], [false]]);
  });

  it("records a no-response system entry without a duplicate toast", async () => {
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-no-response",
      callId: "call-voice-no-response",
      instanceId: "attempt-voice-no-response",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-session-no-response",
      sessionKey: "agent:main:aa:voice-no-response",
      callId: "call-voice-no-response",
      wsUrl: "/ws/voice-session-no-response",
    });
    const onResponseActivityChange = vi.fn();

    render(
      <MemoryRouter>
        <VoiceOrb
          autoStart
          statusRight
          agentId="main"
          sessionKey="agent:main:aa:voice-no-response"
          onResponseActivityChange={onResponseActivityChange}
        />
      </MemoryRouter>,
    );
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));

    act(() => {
      state.callbacks?.onUserTranscript?.({ text: "Are you there?", accepted: true });
      state.callbacks?.onError?.("No model response", "voice_llm_no_response");
    });
    expect(onResponseActivityChange.mock.calls).toEqual([[true], [false]]);
    expect(state.reportVoiceEvent).toHaveBeenCalledWith(state.gateway, {
      sessionKey: "agent:main:aa:voice-no-response",
      event: "no-response",
      text: undefined,
      data: { code: "voice_llm_no_response" },
    });
    expect(state.toastError).not.toHaveBeenCalled();
  });

  it("reuses the prepared session key when a new chat reconnects", async () => {
    state.prepareVoiceSession
      .mockResolvedValueOnce({
        sessionId: "",
        sessionKey: "agent:main:aa:voice-generated",
        callId: "call-reconnect",
        instanceId: "attempt-reconnect",
        voiceBotUrl: "https://voice.example",
        session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
      })
      .mockResolvedValueOnce({
        sessionId: "",
        sessionKey: "agent:main:aa:voice-generated",
        callId: "call-reconnect",
        instanceId: "attempt-reconnect",
        voiceBotUrl: "https://voice.example",
        session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
      });
    state.startPreparedVoiceBotSession
      .mockResolvedValueOnce({
        sessionId: "voice-session-first",
        sessionKey: "agent:main:aa:voice-generated",
        callId: "call-reconnect",
        wsUrl: "/ws/voice-session-first",
      })
      .mockResolvedValueOnce({
        sessionId: "voice-session-second",
        sessionKey: "agent:main:aa:voice-generated",
        callId: "call-reconnect",
        wsUrl: "/ws/voice-session-second",
      });

    renderOrb(vi.fn(), null);
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));

    act(() => state.callbacks?.onDisconnected?.());

    await waitFor(() => expect(state.prepareVoiceSession).toHaveBeenCalledTimes(2));
    expect(state.endVoiceBotSession.mock.invocationCallOrder[0])
      .toBeLessThan(state.disconnect.mock.invocationCallOrder[0]);
    expect(state.prepareVoiceSession.mock.calls[1][1]).toMatchObject({
      sessionKey: "agent:main:aa:voice-generated",
      callId: "call-reconnect",
      instanceId: "attempt-reconnect",
      deferPrime: true,
    });
    expect(state.primeVoiceSession).toHaveBeenCalledTimes(1);
    expect(state.primeVoiceSession.mock.calls).toEqual([
      [state.gateway, {
        sessionKey: "agent:main:aa:voice-generated",
        callId: "call-reconnect",
        instanceId: "attempt-reconnect",
      }],
    ]);
  });

  it("stops a reconnect storm within one shared recovery window", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    state.prepareVoiceSession
      .mockResolvedValueOnce({
        sessionId: "",
        sessionKey: "agent:main:aa:voice-storm",
        callId: "call-storm",
        instanceId: "attempt-storm",
        voiceBotUrl: "https://voice.example",
        session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
      })
      .mockResolvedValueOnce({
        sessionId: "",
        sessionKey: "agent:main:aa:voice-storm",
        callId: "call-storm",
        instanceId: "attempt-storm",
        voiceBotUrl: "https://voice.example",
        session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
      });
    state.startPreparedVoiceBotSession
      .mockResolvedValueOnce({
        sessionId: "voice-session-storm-1",
        sessionKey: "agent:main:aa:voice-storm",
        callId: "call-storm",
        instanceId: "attempt-storm",
        wsUrl: "/ws/voice-session-storm-1",
      })
      .mockResolvedValueOnce({
        sessionId: "voice-session-storm-2",
        sessionKey: "agent:main:aa:voice-storm",
        callId: "call-storm",
        instanceId: "attempt-storm",
        wsUrl: "/ws/voice-session-storm-2",
      });

    renderOrb(vi.fn(), "agent:main:aa:voice-storm");
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));

    act(() => state.callbacks?.onDisconnected?.());
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(2));

    now.mockReturnValue(11_001);
    act(() => state.callbacks?.onDisconnected?.());

    await waitFor(() => expect(state.endPreparedVoiceSession).toHaveBeenCalled());
    expect(state.prepareVoiceSession).toHaveBeenCalledTimes(2);
    expect(state.connect).toHaveBeenCalledTimes(2);
  });

  it("ends the call after three reconnect attempts even inside the time window", async () => {
    state.prepareVoiceSession.mockResolvedValue({
      sessionId: "",
      sessionKey: "agent:main:aa:voice-max-attempts",
      callId: "call-max-attempts",
      instanceId: "attempt-max-attempts",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockImplementation(async () => ({
      sessionId: `voice-session-${state.startPreparedVoiceBotSession.mock.calls.length}`,
      sessionKey: "agent:main:aa:voice-max-attempts",
      callId: "call-max-attempts",
      instanceId: "attempt-max-attempts",
      wsUrl: `/ws/voice-session-${state.startPreparedVoiceBotSession.mock.calls.length}`,
    }));

    renderOrb(vi.fn(), "agent:main:aa:voice-max-attempts");
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));

    for (let expectedConnections = 2; expectedConnections <= 4; expectedConnections += 1) {
      act(() => state.callbacks?.onDisconnected?.());
      await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(expectedConnections));
    }

    act(() => state.callbacks?.onDisconnected?.());
    await waitFor(() => expect(state.endPreparedVoiceSession).toHaveBeenCalled());
    expect(state.prepareVoiceSession).toHaveBeenCalledTimes(4);
    expect(state.connect).toHaveBeenCalledTimes(4);
  });

  it("does not adopt or end a newer runtime instance during reconnect", async () => {
    state.prepareVoiceSession
      .mockResolvedValueOnce({
        sessionId: "",
        sessionKey: "agent:main:aa:voice-superseded",
        callId: "call-superseded",
        instanceId: "attempt-old",
        voiceBotUrl: "https://voice.example",
        session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
      })
      .mockResolvedValueOnce({
        sessionId: "",
        sessionKey: "agent:main:aa:voice-superseded",
        callId: "call-superseded",
        instanceId: "attempt-newer",
        voiceBotUrl: "https://voice.example",
        session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
      });
    state.startPreparedVoiceBotSession.mockResolvedValueOnce({
      sessionId: "voice-session-old",
      sessionKey: "agent:main:aa:voice-superseded",
      callId: "call-superseded",
      instanceId: "attempt-old",
      wsUrl: "/ws/voice-session-old",
    });

    renderOrb(vi.fn(), null);
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));

    act(() => state.callbacks?.onDisconnected?.());

    await waitFor(() => expect(state.endPreparedVoiceSession).toHaveBeenCalled());
    expect(state.startPreparedVoiceBotSession).toHaveBeenCalledTimes(1);
    expect(state.endPreparedVoiceSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ instanceId: "attempt-old" }),
    );
    expect(state.endPreparedVoiceSession).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ instanceId: "attempt-newer" }),
    );
  });
});

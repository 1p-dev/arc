/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  callbacks: null as null | {
    onConnected?: () => void;
    onDisconnected?: () => void;
    onError?: (message: string, code?: string, details?: Record<string, unknown>) => void;
  },
  connect: vi.fn(),
  disconnect: vi.fn(),
  endPreparedVoiceSession: vi.fn(),
  endVoiceBotSession: vi.fn(),
  gateway: { request: vi.fn() },
  getPreparedVoiceSession: vi.fn(),
  getVoiceBotCall: vi.fn(),
  prepareVoiceSession: vi.fn(),
  primeVoiceSession: vi.fn(),
  refreshCredentials: vi.fn(),
  startPreparedVoiceBotSession: vi.fn(),
}));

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

    enableMic() {}
  },
}));

vi.mock("@/components/voice/VoiceConfigurationForm", () => ({
  VoiceConfigurationForm: () => <div data-testid="voice-configuration" />,
}));

vi.mock("@/contexts/VoiceSettingsContext", () => ({
  useVoiceSettings: () => ({
    settings: {
      agentId: "main",
      sttProvider: "elevenlabs",
      sttModel: "scribe_v2_realtime",
      sttLanguage: "en",
      sttCredentialId: "voice:elevenlabs:default",
      ttsProvider: "elevenlabs",
      ttsModel: "eleven_flash_v2_5",
      ttsVoiceId: "voice-1",
      ttsInstructions: "",
      ttsSpeed: 1,
      ttsCredentialId: "voice:elevenlabs:default",
    },
    update: vi.fn(),
  }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/hooks/useVoiceCredentials", () => ({
  useVoiceCredentials: () => ({
    api: { upsertCredential: vi.fn() },
    credentials: [{ credentialId: "voice:elevenlabs:default", provider: "elevenlabs" }],
    error: null,
    loading: false,
    ready: true,
    refresh: state.refreshCredentials,
  }),
}));

vi.mock("@/gateway/voiceGatewayApi", () => ({
  endPreparedVoiceSession: state.endPreparedVoiceSession,
  getPreparedVoiceSession: state.getPreparedVoiceSession,
  prepareVoiceSession: state.prepareVoiceSession,
  primeVoiceSession: state.primeVoiceSession,
  useVoiceModels: () => null,
}));

vi.mock("@/gateway/voiceBotApi", () => ({
  buildVoiceBotWsUrl: (_base: string, path: string) => `wss://voice.example${path}`,
  endVoiceBotSession: state.endVoiceBotSession,
  getVoiceBotCall: state.getVoiceBotCall,
  startPreparedVoiceBotSession: state.startPreparedVoiceBotSession,
}));

import VoicePage from "@/pages/Voice";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function renderPage() {
  return render(
    <MemoryRouter>
      <VoicePage />
    </MemoryRouter>,
  );
}

describe("VoicePage call lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.callbacks = null;
    state.connect.mockResolvedValue(undefined);
    state.disconnect.mockResolvedValue(undefined);
    state.endPreparedVoiceSession.mockResolvedValue(undefined);
    state.endVoiceBotSession.mockResolvedValue(undefined);
    state.getPreparedVoiceSession.mockResolvedValue(null);
    state.getVoiceBotCall.mockResolvedValue(null);
    state.primeVoiceSession.mockResolvedValue(undefined);
    state.refreshCredentials.mockResolvedValue([]);
  });

  afterEach(() => cleanup());

  it("cleans a prepared session that resolves after unmount", async () => {
    const preparation = deferred<{
      sessionKey: string;
      callId: string;
      instanceId: string;
      voiceBotUrl: string;
      session: Record<string, string>;
    }>();
    state.prepareVoiceSession.mockReturnValue(preparation.promise);
    const { unmount } = renderPage();

    fireEvent.click(screen.getByRole("button", { name: "Start call" }));
    await waitFor(() => expect(state.prepareVoiceSession).toHaveBeenCalledTimes(1));
    expect(state.prepareVoiceSession.mock.calls[0][1]).not.toHaveProperty(
      "voiceModelProvider",
    );
    expect(state.prepareVoiceSession.mock.calls[0][1]).not.toHaveProperty("voiceModel");
    unmount();

    preparation.resolve({
      sessionKey: "agent:main:aa:voice-page",
      callId: "call-page-late",
      instanceId: "attempt-page-late",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });

    await waitFor(() => {
      expect(state.endPreparedVoiceSession).toHaveBeenCalledWith(state.gateway, {
        sessionKey: "agent:main:aa:voice-page",
        callId: "call-page-late",
        instanceId: "attempt-page-late",
      });
    });
    expect(state.startPreparedVoiceBotSession).not.toHaveBeenCalled();
  });

  it("handles a terminal provider error once and keeps the runtime instance locator", async () => {
    state.prepareVoiceSession.mockResolvedValue({
      sessionKey: "agent:main:aa:voice-page",
      callId: "call-page-terminal",
      instanceId: "attempt-page-terminal",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-page-terminal",
      sessionKey: "agent:main:aa:voice-page",
      callId: "call-page-terminal",
      wsUrl: "/ws/voice-page-terminal",
    });
    renderPage();

    fireEvent.click(screen.getByRole("button", { name: "Start call" }));
    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));

    act(() => {
      state.callbacks?.onError?.("Provider rejected the key", "voice_provider_auth", {
        terminal: true,
        guidance: "Reconnect it.",
      });
      state.callbacks?.onError?.("Provider rejected the key", "voice_provider_auth", {
        terminal: true,
        guidance: "Reconnect it.",
      });
    });

    await waitFor(() => expect(state.endPreparedVoiceSession).toHaveBeenCalledTimes(1));
    expect(state.endPreparedVoiceSession).toHaveBeenCalledWith(state.gateway, {
      sessionKey: "agent:main:aa:voice-page",
      callId: "call-page-terminal",
      instanceId: "attempt-page-terminal",
    });
    expect(state.endVoiceBotSession).toHaveBeenCalledTimes(1);
    expect(state.endVoiceBotSession).toHaveBeenCalledWith("https://voice.example", {
      sessionId: "voice-page-terminal",
      sessionKey: "agent:main:aa:voice-page",
      callId: "call-page-terminal",
      instanceId: "attempt-page-terminal",
    });
  });

  it("connects the voice bot without waiting for the agent prime", async () => {
    const prime = deferred<void>();
    state.prepareVoiceSession.mockResolvedValue({
      sessionKey: "agent:main:aa:voice-page-fast",
      callId: "call-page-fast",
      instanceId: "attempt-page-fast",
      voiceBotUrl: "https://voice.example",
      session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
    });
    state.primeVoiceSession.mockReturnValue(prime.promise);
    state.startPreparedVoiceBotSession.mockResolvedValue({
      sessionId: "voice-page-fast",
      sessionKey: "agent:main:aa:voice-page-fast",
      callId: "call-page-fast",
      wsUrl: "/ws/voice-page-fast",
    });
    renderPage();

    fireEvent.click(screen.getByRole("button", { name: "Start call" }));

    await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));
    expect(state.prepareVoiceSession.mock.calls[0][1]).toHaveProperty("deferPrime", true);
    expect(state.primeVoiceSession).toHaveBeenCalledWith(state.gateway, {
      sessionKey: "agent:main:aa:voice-page-fast",
      callId: "call-page-fast",
      instanceId: "attempt-page-fast",
    });
    expect(state.primeVoiceSession.mock.invocationCallOrder[0]).toBeLessThan(
      state.startPreparedVoiceBotSession.mock.invocationCallOrder[0],
    );

    prime.resolve(undefined);
  });
});

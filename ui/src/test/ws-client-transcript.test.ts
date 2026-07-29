import { afterEach, describe, expect, it, vi } from "vitest";

import {
  WebSocketVoiceClient,
  type UserTranscriptData,
} from "@/components/voice/wsClient";
import { GatewayClient } from "@/gateway/client";
import type { ConnectionStatus, GatewayConfig } from "@/gateway/types";

type DispatchableClient = {
  dispatchRTVIMessage(message: {
    type: string;
    data?: Record<string, unknown>;
  }): void;
  handleAudioFrame(audio: Int16Array, sampleRate: number): void;
  playWorklet: { port: { postMessage: ReturnType<typeof vi.fn> } };
};

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  binaryType = "";
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  serverClose(code = 1006, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  send(): void {}
}

afterEach(() => {
  FakeWebSocket.instances = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WebSocketVoiceClient transcript semantics", () => {
  it("preserves terminal provider error details", () => {
    const onError = vi.fn();
    const client = new WebSocketVoiceClient({ onError }) as unknown as DispatchableClient;

    client.dispatchRTVIMessage({
      type: "bot-error",
      data: {
        message: "OpenAI rejected the saved voice key.",
        code: "voice_provider_auth",
        terminal: true,
        provider: "openai",
        guidance: "Reconnect the key in Voice settings.",
      },
    });

    expect(onError).toHaveBeenCalledWith(
      "OpenAI rejected the saved voice key.",
      "voice_provider_auth",
      {
        terminal: true,
        provider: "openai",
        guidance: "Reconnect the key in Voice settings.",
      },
    );
  });

  it("preserves interim and final state from user transcription messages", () => {
    const received: UserTranscriptData[] = [];
    const client = new WebSocketVoiceClient({
      onUserTranscript: (data) => received.push(data),
    }) as unknown as DispatchableClient;

    client.dispatchRTVIMessage({
      type: "user-transcription",
      data: { text: "still talking", final: false },
    });
    client.dispatchRTVIMessage({
      type: "user-transcription",
      data: { text: "finished talking", final: true },
    });

    expect(received).toEqual([
      { text: "still talking", final: false, accepted: false },
      { text: "finished talking", final: true, accepted: false },
    ]);
  });

  it("marks user LLM text as an accepted turn", () => {
    const received: UserTranscriptData[] = [];
    const client = new WebSocketVoiceClient({
      onUserTranscript: (data) => received.push(data),
    }) as unknown as DispatchableClient;

    client.dispatchRTVIMessage({
      type: "user-llm-text",
      data: { text: "the accepted turn" },
    });

    expect(received).toEqual([
      { text: "the accepted turn", final: true, accepted: true },
    ]);
  });

  it("does not surface parenthetical sound events", () => {
    const received: UserTranscriptData[] = [];
    const client = new WebSocketVoiceClient({
      onUserTranscript: (data) => received.push(data),
    }) as unknown as DispatchableClient;

    client.dispatchRTVIMessage({
      type: "user-transcription",
      data: { text: "(coughing)", final: true },
    });

    expect(received).toEqual([]);
  });
});

describe("WebSocketVoiceClient connection lifecycle", () => {
  it("does not report connect success before the socket is open", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const client = new WebSocketVoiceClient({});
    vi.spyOn(client as never, "startPlayback").mockResolvedValue(undefined);
    vi.spyOn(client as never, "startMic").mockResolvedValue(undefined);
    let connected = false;

    const pending = client.connect("wss://voice.example.test").then(() => {
      connected = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(connected).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(1);

    FakeWebSocket.instances[0].open();
    await pending;
    expect(connected).toBe(true);
  });

  it("ignores late assistant audio until the accepted user turn stops", () => {
    const client = new WebSocketVoiceClient({}) as unknown as DispatchableClient;
    const postMessage = vi.fn();
    client.playWorklet = { port: { postMessage } };

    client.dispatchRTVIMessage({ type: "user-started-speaking" });
    client.handleAudioFrame(new Int16Array([1, 2]), 24_000);

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenLastCalledWith({ event: "interrupt" });

    client.dispatchRTVIMessage({ type: "user-stopped-speaking" });
    client.handleAudioFrame(new Int16Array([3, 4]), 24_000);

    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage.mock.calls[1][0]).toMatchObject({ event: "write" });
  });

  it("ignores callbacks from a socket replaced during reconnect", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const received: string[] = [];
    const client = new WebSocketVoiceClient({
      onUserTranscript: ({ text }) => received.push(text),
    });
    vi.spyOn(client as never, "startPlayback").mockResolvedValue(undefined);
    vi.spyOn(client as never, "startMic").mockResolvedValue(undefined);

    const firstConnect = client.connect("wss://voice.example.test/first");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const first = FakeWebSocket.instances[0];
    first.open();
    await firstConnect;

    await client.disconnect();
    const secondConnect = client.connect("wss://voice.example.test/second");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = FakeWebSocket.instances[1];
    second.open();
    await secondConnect;

    first.onmessage?.({
      data: JSON.stringify({
        type: "user-transcription",
        data: { text: "stale", final: true },
      }),
    });
    second.onmessage?.({
      data: JSON.stringify({
        type: "user-transcription",
        data: { text: "current", final: true },
      }),
    });
    await Promise.resolve();

    expect(received).toEqual(["current"]);
  });
});

describe("GatewayClient connection lifecycle", () => {
  it("rejects an in-flight request as soon as its socket closes", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const client = new GatewayClient();
    const harness = client as unknown as {
      openSocket(config: GatewayConfig): void;
      _status: ConnectionStatus;
    };
    harness.openSocket({ url: "wss://gateway.example.test" } as GatewayConfig);
    harness._status = "connected";

    const pending = client.request("chat.send", { message: "keep me safe" });
    FakeWebSocket.instances[0]!.serverClose();

    await expect(pending).rejects.toThrow("Connection closed");
    client.disconnect();
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

import { WebSocketVoiceClient } from "@/components/voice/wsClient";

/**
 * A live call must open on the chosen microphone and be able to move to
 * another one mid-call. Both go through `getUserMedia`, so the constraint it
 * receives is the thing worth pinning down: `ideal` is a preference the browser
 * may ignore, and ignoring it is exactly how a call ends up on the wrong mic.
 */

type PrivateClient = {
  startMic(): Promise<void>;
};

function fakeStream(deviceId: string) {
  const track = { stop: vi.fn(), enabled: true, onended: null, getSettings: () => ({ deviceId }) };
  return {
    track,
    stream: {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    } as unknown as MediaStream,
  };
}

const DEVICES = [
  { deviceId: "default", groupId: "group-built-in", kind: "audioinput", label: "Default" },
  { deviceId: "built-in", groupId: "group-built-in", kind: "audioinput", label: "Built-in mic" },
  { deviceId: "desk-mic", groupId: "group-desk", kind: "audioinput", label: "Desk microphone" },
  { deviceId: "headset", groupId: "group-headset", kind: "audioinput", label: "Headset" },
] as unknown as MediaDeviceInfo[];

function installAudioHarness() {
  const getUserMedia = vi.fn(async (constraints: MediaStreamConstraints) => {
    const requested = (constraints.audio as MediaTrackConstraints | undefined)?.deviceId;
    const id = typeof requested === "object" && requested
      ? ((requested as { exact?: string; ideal?: string }).exact
        ?? (requested as { ideal?: string }).ideal
        ?? "built-in")
      : "built-in";
    return fakeStream(id).stream;
  });

  const originalMediaDevices = navigator.mediaDevices;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia,
      enumerateDevices: vi.fn(async () => DEVICES),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });

  class FakeAudioContext {
    audioWorklet = { addModule: vi.fn(async () => {}) };
    destination = {};
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
    createAnalyser = vi.fn(() => ({
      fftSize: 0,
      frequencyBinCount: 128,
      getByteFrequencyData: vi.fn(),
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));
    close = vi.fn(async () => {});
  }
  class FakeAudioWorkletNode {
    port = { onmessage: null, postMessage: vi.fn() };
    connect = vi.fn();
    disconnect = vi.fn();
  }

  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(() => "blob:worklet") });

  return {
    getUserMedia,
    restore: () => {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: originalMediaDevices,
      });
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WebSocketVoiceClient microphone selection", () => {
  it("opens the call on the stored choice, binding rather than preferring it", async () => {
    const harness = installAudioHarness();
    try {
      const client = new WebSocketVoiceClient({}, { inputDeviceId: "desk-mic" });
      await (client as unknown as PrivateClient).startMic();

      expect(harness.getUserMedia).toHaveBeenCalledTimes(1);
      const constraints = harness.getUserMedia.mock.calls[0][0].audio as MediaTrackConstraints;
      expect(constraints.deviceId).toEqual({ exact: "desk-mic" });
      // The call's audio processing settings survive the device constraint.
      expect(constraints.echoCancellation).toBe(true);
      expect(constraints.autoGainControl).toBe(false);
    } finally {
      harness.restore();
    }
  });

  it.each([
    ["NotAllowedError", "Arc can't use your microphone. Allow it for this page in your browser, then try again."],
    ["NotFoundError", "Arc can't find a microphone. Connect one, then try again."],
    ["NotReadableError", "Arc couldn't open your microphone. Another program may be using it. Close that program, then try again."],
    ["AbortError", "Microphone access failed"],
  ])("says what to do when the browser gives no microphone (%s)", async (name, message) => {
    const harness = installAudioHarness();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      harness.getUserMedia.mockRejectedValue(new DOMException("Permission denied", name));
      const onError = vi.fn();
      await (new WebSocketVoiceClient({ onError }) as unknown as PrivateClient).startMic();
      expect(onError.mock.calls).toEqual([[message]]);
    } finally {
      logged.mockRestore();
      harness.restore();
    }
  });

  it("follows the OS default when nothing is chosen", async () => {
    const harness = installAudioHarness();
    try {
      const client = new WebSocketVoiceClient({});
      await (client as unknown as PrivateClient).startMic();

      const constraints = harness.getUserMedia.mock.calls[0][0].audio as MediaTrackConstraints;
      expect(constraints.deviceId).toBeUndefined();
    } finally {
      harness.restore();
    }
  });

  it("moves a live call onto a microphone chosen mid-call", async () => {
    const harness = installAudioHarness();
    try {
      const client = new WebSocketVoiceClient({});
      await (client as unknown as PrivateClient).startMic();

      client.setInputDevice("headset");

      await vi.waitFor(() => expect(harness.getUserMedia).toHaveBeenCalledTimes(2));
      const constraints = harness.getUserMedia.mock.calls[1][0].audio as MediaTrackConstraints;
      expect(constraints.deviceId).toEqual({ exact: "headset" });
    } finally {
      harness.restore();
    }
  });
});

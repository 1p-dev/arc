import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useAudioRecorder } from "@/hooks/useAudioRecorder";

/**
 * Switching microphone must reach the capture already running, not just the
 * next one. The recorder captures through a destination node precisely so the
 * source can be swapped underneath a live MediaRecorder.
 */

function fakeTrack(deviceId: string) {
  return {
    stop: vi.fn(),
    onended: null as (() => void) | null,
    getSettings: () => ({ deviceId }),
  };
}

function fakeStream(deviceId: string) {
  const track = fakeTrack(deviceId);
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
] as unknown as MediaDeviceInfo[];

class FakeMediaRecorder {
  static isTypeSupported() {
    return true;
  }

  state: MediaRecorder["state"] = "inactive";
  onstart: ((event: Event) => void) | null = null;
  onstop: ((event: Event) => void) | null = null;
  ondataavailable: ((event: BlobEvent) => void) | null = null;

  start() {
    this.state = "recording";
    this.onstart?.(new Event("start"));
  }

  pause() {}
  resume() {}

  stop() {
    this.state = "inactive";
    this.onstop?.(new Event("stop"));
  }

  requestData() {}
}

function installHarness() {
  const first = fakeStream("built-in");
  const second = fakeStream("desk-mic");
  const streams = [first.stream, second.stream];
  const getUserMedia = vi.fn(async () => streams.shift() ?? second.stream);
  const enumerateDevices = vi.fn(async () => DEVICES);

  const analyser = {
    fftSize: 0,
    frequencyBinCount: 64,
    getByteTimeDomainData: (data: Uint8Array) => data.fill(128),
  } as unknown as AnalyserNode;
  const sources: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];

  class FakeAudioContext {
    state: AudioContextState = "running";

    createMediaStreamSource() {
      const node = { connect: vi.fn(), disconnect: vi.fn() };
      sources.push(node);
      return node;
    }

    createAnalyser() {
      return analyser;
    }

    createMediaStreamDestination() {
      return {
        stream: { getTracks: () => [] },
        channelCount: 2,
        channelCountMode: "max",
      };
    }

    close() {
      return Promise.resolve();
    }
  }

  const originalMediaDevices = navigator.mediaDevices;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia, enumerateDevices, addEventListener: vi.fn(), removeEventListener: vi.fn() },
  });
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());

  return {
    getUserMedia,
    sources,
    first,
    second,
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

describe("useAudioRecorder microphone switching", () => {
  it("moves a recording in progress onto the newly chosen microphone", async () => {
    const harness = installHarness();
    try {
      const { result } = renderHook(() => useAudioRecorder());

      await act(async () => {
        await result.current[1].start();
      });
      expect(result.current[0].phase).toBe("recording");
      expect(harness.getUserMedia).toHaveBeenCalledTimes(1);

      await act(async () => {
        result.current[1].setInputDevice("desk-mic");
      });

      await waitFor(() => expect(harness.getUserMedia).toHaveBeenCalledTimes(2));
      // `exact`, not `ideal`: asked for a device while one is already open, the
      // browser may hand back the open one and report success.
      expect(harness.getUserMedia).toHaveBeenLastCalledWith({
        audio: { deviceId: { exact: "desk-mic" } },
      });
      // The old capture is released and the new source is wired into the
      // still-running graph, so the recorder never restarts.
      await waitFor(() => expect(harness.first.track.stop).toHaveBeenCalled());
      expect(harness.sources).toHaveLength(2);
      expect(harness.sources[0].disconnect).toHaveBeenCalled();
      expect(harness.sources[1].connect).toHaveBeenCalledTimes(2); // analyser + capture entry
      expect(result.current[0].phase).toBe("recording");
    } finally {
      harness.restore();
    }
  });

  it("opens a new recording on the stored choice rather than the default", async () => {
    const harness = installHarness();
    try {
      const { result } = renderHook(() => useAudioRecorder());

      await act(async () => {
        await result.current[1].start({ deviceId: "desk-mic" });
      });

      expect(harness.getUserMedia).toHaveBeenCalledWith({
        audio: { deviceId: { exact: "desk-mic" } },
      });
    } finally {
      harness.restore();
    }
  });

  it("retries an explicit pick rather than treating a repeat as a no-op", async () => {
    const harness = installHarness();
    try {
      const { result } = renderHook(() => useAudioRecorder());

      await act(async () => {
        await result.current[1].start({ deviceId: "desk-mic" });
      });
      expect(harness.getUserMedia).toHaveBeenCalledTimes(1);

      // Same id as the capture already carries. A silent no-op here would
      // strand an operator whose first attempt failed.
      await act(async () => {
        result.current[1].setInputDevice("desk-mic");
      });

      await waitFor(() => expect(harness.getUserMedia).toHaveBeenCalledTimes(2));
    } finally {
      harness.restore();
    }
  });

  it("falls back to the default when the chosen microphone cannot be opened", async () => {
    const harness = installHarness();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { result } = renderHook(() => useAudioRecorder());

      await act(async () => {
        await result.current[1].start();
      });

      harness.getUserMedia.mockImplementationOnce(async () => {
        throw Object.assign(new Error("device gone"), { name: "OverconstrainedError" });
      });

      await act(async () => {
        result.current[1].setInputDevice("desk-mic");
      });

      // Two more calls: the exact attempt, then the unconstrained retry.
      await waitFor(() => expect(harness.getUserMedia).toHaveBeenCalledTimes(3));
      expect(harness.getUserMedia).toHaveBeenLastCalledWith({ audio: {} });
      expect(result.current[0].phase).toBe("recording");
    } finally {
      warn.mockRestore();
      harness.restore();
    }
  });
});

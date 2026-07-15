import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useAudioRecorder } from "@/hooks/useAudioRecorder";

describe("useAudioRecorder warm-up cancellation", () => {
  it("stays idle and releases a microphone stream that arrives after cancellation", async () => {
    const originalMediaDevices = navigator.mediaDevices;
    const stopTrack = vi.fn();
    const stream = {
      getTracks: () => [{ stop: stopTrack }],
    } as unknown as MediaStream;
    let resolveStream: ((stream: MediaStream) => void) | undefined;
    const getUserMedia = vi.fn(() => new Promise<MediaStream>((resolve) => {
      resolveStream = resolve;
    }));

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    try {
      const { result } = renderHook(() => useAudioRecorder());
      let startPromise: Promise<void> | undefined;

      act(() => {
        startPromise = result.current[1].start();
      });
      expect(result.current[0].phase).toBe("warming");

      act(() => {
        result.current[1].cancel();
      });
      expect(result.current[0].phase).toBe("idle");

      await act(async () => {
        resolveStream?.(stream);
        await startPromise;
      });

      expect(stopTrack).toHaveBeenCalledOnce();
      expect(result.current[0].phase).toBe("idle");
    } finally {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: originalMediaDevices,
      });
    }
  });

  it("pauses and resumes the active MediaRecorder without discarding capture", async () => {
    const originalMediaDevices = navigator.mediaDevices;
    const stopTrack = vi.fn();
    const stream = {
      getTracks: () => [{ stop: stopTrack }],
    } as unknown as MediaStream;
    const getUserMedia = vi.fn(async () => stream);

    class FakeMediaRecorder {
      static latest: FakeMediaRecorder | undefined;

      static isTypeSupported() {
        return true;
      }

      state: MediaRecorder["state"] = "inactive";
      onstart: ((event: Event) => void) | null = null;
      onstop: ((event: Event) => void) | null = null;
      ondataavailable: ((event: BlobEvent) => void) | null = null;

      constructor() {
        FakeMediaRecorder.latest = this;
      }

      start() {
        this.state = "recording";
        this.onstart?.(new Event("start"));
      }

      pause = vi.fn(() => {
        this.state = "paused";
      });

      resume = vi.fn(() => {
        this.state = "recording";
      });

      stop() {
        this.state = "inactive";
        this.onstop?.(new Event("stop"));
      }

      requestData() {}
    }

    const analyser = {
      fftSize: 0,
      frequencyBinCount: 64,
      getByteTimeDomainData: (data: Uint8Array) => data.fill(128),
    } as unknown as AnalyserNode;
    class FakeAudioContext {
      createMediaStreamSource() {
        return { connect: vi.fn() };
      }

      createAnalyser() {
        return analyser;
      }

      close() {
        return Promise.resolve();
      }
    }

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    try {
      const { result } = renderHook(() => useAudioRecorder());

      await act(async () => {
        await result.current[1].start();
      });
      expect(result.current[0].phase).toBe("recording");

      act(() => {
        result.current[1].pause();
      });
      expect(FakeMediaRecorder.latest?.pause).toHaveBeenCalledOnce();
      expect(result.current[0].phase).toBe("paused");

      act(() => {
        result.current[1].resume();
      });
      expect(FakeMediaRecorder.latest?.resume).toHaveBeenCalledOnce();
      expect(result.current[0].phase).toBe("recording");

      act(() => {
        result.current[1].cancel();
      });
      expect(stopTrack).toHaveBeenCalledOnce();
      expect(result.current[0].phase).toBe("idle");
    } finally {
      vi.unstubAllGlobals();
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: originalMediaDevices,
      });
    }
  });
});

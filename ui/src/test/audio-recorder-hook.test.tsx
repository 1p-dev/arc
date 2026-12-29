import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useAudioRecorder } from "@/hooks/useAudioRecorder";
import { audioLevelFromAmplitude } from "@/lib/audio-level-history";

describe("useAudioRecorder warm-up cancellation", () => {
  it("can remain visibly dormant while an agent reply is pending", () => {
    const { result } = renderHook(() => useAudioRecorder());

    act(() => {
      result.current[1].setWaiting();
    });
    expect(result.current[0]).toMatchObject({
      phase: "waiting",
      elapsed: 0,
      waveform: null,
      streaming: false,
    });

    act(() => {
      result.current[1].setIdle();
    });
    expect(result.current[0].phase).toBe("idle");
  });

  it("stays idle and releases a microphone stream that arrives after cancellation", async () => {
    const originalMediaDevices = navigator.mediaDevices;
    const stopTrack = vi.fn();
    const stream = {
      getTracks: () => [{ stop: stopTrack }],
      getAudioTracks: () => [{ stop: stopTrack, onended: null }],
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

  it("resumes suspended audio analysis and honours the selected microphone", async () => {
    const originalMediaDevices = navigator.mediaDevices;
    const stopTrack = vi.fn();
    const stream = {
      getTracks: () => [{ stop: stopTrack }],
      getAudioTracks: () => [{ stop: stopTrack, onended: null }],
    } as unknown as MediaStream;
    const getUserMedia = vi.fn(async () => stream);
    const resumeAudioContext = vi.fn(async () => {});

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

    const analyser = {
      fftSize: 0,
      frequencyBinCount: 64,
      getByteTimeDomainData: (data: Uint8Array) => data.fill(128),
      // The meter's bass, mid and treble read the spectrum; silent here.
      getByteFrequencyData: (data: Uint8Array) => data.fill(0),
      context: { sampleRate: 48_000 },
    } as unknown as AnalyserNode;
    class FakeAudioContext {
      state: AudioContextState = "suspended";

      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }

      // Capture always runs through a destination node so a mid-recording
      // device switch can replace the source without restarting the recorder.
      createMediaStreamDestination() {
        return { stream: { getTracks: () => [] }, channelCount: 2, channelCountMode: "max" };
      }

      createAnalyser() {
        return analyser;
      }

      resume = resumeAudioContext;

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
        await result.current[1].start({ deviceId: "desk-mic" });
      });

      // `exact`: a stored preference is an explicit choice, and `ideal` would
      // let the browser open the default while the panel showed the chosen mic.
      expect(getUserMedia).toHaveBeenCalledWith({
        audio: { deviceId: { exact: "desk-mic" } },
      });
      expect(resumeAudioContext).toHaveBeenCalledOnce();
      expect(result.current[0].phase).toBe("recording");

      act(() => {
        result.current[1].cancel();
      });
      expect(stopTrack).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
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
      getAudioTracks: () => [{ stop: stopTrack, onended: null }],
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
      // The meter's bass, mid and treble read the spectrum; silent here.
      getByteFrequencyData: (data: Uint8Array) => data.fill(0),
      context: { sampleRate: 48_000 },
    } as unknown as AnalyserNode;
    class FakeAudioContext {
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }

      // Capture always runs through a destination node so a mid-recording
      // device switch can replace the source without restarting the recorder.
      createMediaStreamDestination() {
        return { stream: { getTracks: () => [] }, channelCount: 2, channelCountMode: "max" };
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

  it("uses periodic data flushes for every standalone streaming WebM chunk", async () => {
    const originalMediaDevices = navigator.mediaDevices;
    const stopTrack = vi.fn();
    const stream = {
      getTracks: () => [{ stop: stopTrack }],
      getAudioTracks: () => [{ stop: stopTrack, onended: null }],
    } as unknown as MediaStream;
    const getUserMedia = vi.fn(async () => stream);

    class FakeMediaRecorder {
      static instances: FakeMediaRecorder[] = [];

      static isTypeSupported() {
        return true;
      }

      state: MediaRecorder["state"] = "inactive";
      onstart: ((event: Event) => void) | null = null;
      onstop: ((event: Event) => void) | null = null;
      ondataavailable: ((event: BlobEvent) => void) | null = null;
      start = vi.fn((_: number) => {
        this.state = "recording";
        this.onstart?.(new Event("start"));
      });

      constructor() {
        FakeMediaRecorder.instances.push(this);
      }

      pause() {}
      resume() {}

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
      // The meter's bass, mid and treble read the spectrum; silent here.
      getByteFrequencyData: (data: Uint8Array) => data.fill(0),
      context: { sampleRate: 48_000 },
    } as unknown as AnalyserNode;
    class FakeAudioContext {
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }

      // Capture always runs through a destination node so a mid-recording
      // device switch can replace the source without restarting the recorder.
      createMediaStreamDestination() {
        return { stream: { getTracks: () => [] }, channelCount: 2, channelCountMode: "max" };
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
    vi.useFakeTimers();

    try {
      const { result } = renderHook(() => useAudioRecorder());

      await act(async () => {
        await result.current[1].start({
          chunkMs: 2_000,
          onChunk: vi.fn(),
        });
      });

      expect(FakeMediaRecorder.instances).toHaveLength(1);
      expect(FakeMediaRecorder.instances[0]?.start).toHaveBeenCalledWith(1_000);

      act(() => {
        vi.advanceTimersByTime(2_000);
      });

      expect(FakeMediaRecorder.instances).toHaveLength(2);
      expect(FakeMediaRecorder.instances[1]?.start).toHaveBeenCalledWith(1_000);

      act(() => {
        result.current[1].cancel();
      });
      expect(stopTrack).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: originalMediaDevices,
      });
    }
  });

  it("arms immediately but starts delayed capture only after sustained speech", async () => {
    const originalMediaDevices = navigator.mediaDevices;
    const stopTrack = vi.fn();
    const inputStream = {
      getTracks: () => [{ stop: stopTrack }],
      getAudioTracks: () => [{ stop: stopTrack, onended: null }],
    } as unknown as MediaStream;
    const delayedStream = {
      getTracks: () => [],
    } as unknown as MediaStream;
    const getUserMedia = vi.fn(async () => inputStream);
    let sample = 128;
    let now = 0;
    let nextFrame: FrameRequestCallback | undefined;

    class FakeMediaRecorder {
      static latest: FakeMediaRecorder | undefined;
      static constructedWith: MediaStream | undefined;

      static isTypeSupported() {
        return true;
      }

      state: MediaRecorder["state"] = "inactive";
      onstart: ((event: Event) => void) | null = null;
      onstop: ((event: Event) => void) | null = null;
      ondataavailable: ((event: BlobEvent) => void) | null = null;

      constructor(stream: MediaStream) {
        FakeMediaRecorder.latest = this;
        FakeMediaRecorder.constructedWith = stream;
      }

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

    const analyser = {
      fftSize: 0,
      frequencyBinCount: 128,
      getByteTimeDomainData: (data: Uint8Array) => data.fill(sample),
      // The meter's bass, mid and treble read the spectrum; silent here.
      getByteFrequencyData: (data: Uint8Array) => data.fill(0),
      context: { sampleRate: 48_000 },
    } as unknown as AnalyserNode;
    const delayNode = {
      delayTime: { value: 0 },
      connect: vi.fn(),
    } as unknown as DelayNode;
    const sourceNode = {
      connect: vi.fn(),
      disconnect: vi.fn(),
    } as unknown as MediaStreamAudioSourceNode;
    class FakeAudioContext {
      state: AudioContextState = "running";

      createMediaStreamSource() {
        return sourceNode;
      }

      createAnalyser() {
        return analyser;
      }

      createDelay() {
        return delayNode;
      }

      createMediaStreamDestination() {
        return { stream: delayedStream } as MediaStreamAudioDestinationNode;
      }

      resume() {
        return Promise.resolve();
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
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      nextFrame = callback;
      return 1;
    }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);

    try {
      const { result } = renderHook(() => useAudioRecorder());

      await act(async () => {
        await result.current[1].start({
          startOnSpeech: { preRollMs: 500 },
          gapDetection: { isEnabled: () => false, onGap: vi.fn() },
        });
      });

      expect(result.current[0].phase).toBe("listening");
      expect(FakeMediaRecorder.latest).toBeUndefined();

      await act(async () => {
        sample = 128;
        now = 500;
        nextFrame?.(now);
      });
      expect(FakeMediaRecorder.latest).toBeUndefined();

      for (const frameNow of [520, 600, 680]) {
        await act(async () => {
          sample = 160;
          now = frameNow;
          nextFrame?.(now);
          await Promise.resolve();
        });
      }

      expect(FakeMediaRecorder.constructedWith).toBe(delayedStream);
      expect(delayNode.delayTime.value).toBeCloseTo(0.66, 2);
      expect(result.current[0].phase).toBe("recording");

      act(() => {
        result.current[1].cancel();
      });
      expect(stopTrack).toHaveBeenCalledOnce();
    } finally {
      nowSpy.mockRestore();
      vi.unstubAllGlobals();
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: originalMediaDevices,
      });
    }
  });

  it("feeds the shared level history every analyser frame and keeps it across a pause", async () => {
    const originalMediaDevices = navigator.mediaDevices;
    const stream = {
      getTracks: () => [{ stop: vi.fn() }],
      getAudioTracks: () => [{ stop: vi.fn(), onended: null }],
    } as unknown as MediaStream;
    const getUserMedia = vi.fn(async () => stream);
    let sample = 128;
    let nextFrame: FrameRequestCallback | undefined;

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

      pause() {
        this.state = "paused";
      }

      resume() {
        this.state = "recording";
      }

      stop() {
        this.state = "inactive";
        this.onstop?.(new Event("stop"));
      }

      requestData() {}
    }

    const analyser = {
      fftSize: 0,
      frequencyBinCount: 64,
      getByteTimeDomainData: (data: Uint8Array) => data.fill(sample),
      // The meter's bass, mid and treble read the spectrum; silent here.
      getByteFrequencyData: (data: Uint8Array) => data.fill(0),
      context: { sampleRate: 48_000 },
    } as unknown as AnalyserNode;
    class FakeAudioContext {
      state: AudioContextState = "running";

      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }

      createMediaStreamDestination() {
        return { stream: { getTracks: () => [] }, channelCount: 2, channelCountMode: "max" };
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
    const requestFrame = vi.fn((callback: FrameRequestCallback) => {
      nextFrame = callback;
      return 1;
    });
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    try {
      const { result } = renderHook(() => useAudioRecorder());
      await act(async () => {
        await result.current[1].start();
      });
      const history = result.current[0].waveform;
      expect(history).not.toBeNull();

      // Each analyser frame writes the latest level and the loudest of the bar so far.
      await act(async () => {
        sample = 192;
        nextFrame?.(10);
      });
      expect(history?.current).toBeCloseTo(audioLevelFromAmplitude(0.5));
      await act(async () => {
        sample = 140;
        nextFrame?.(26);
      });
      expect(history?.current).toBeCloseTo(audioLevelFromAmplitude(12 / 128));
      expect(history?.barPeak).toBeCloseTo(audioLevelFromAmplitude(0.5));
      // One shared object per recording: the painter scrolls it in place and React never re-renders per frame.
      expect(result.current[0].waveform).toBe(history);

      // Pausing stops sampling and keeps the object; resuming samples into the same object.
      const framesBeforePause = requestFrame.mock.calls.length;
      await act(async () => {
        await result.current[1].pause();
      });
      expect(result.current[0].phase).toBe("paused");
      expect(result.current[0].waveform).toBe(history);
      expect(requestFrame.mock.calls.length).toBe(framesBeforePause);

      act(() => {
        result.current[1].resume();
      });
      expect(requestFrame.mock.calls.length).toBe(framesBeforePause + 1);
      await act(async () => {
        sample = 128;
        nextFrame?.(5_000);
      });
      expect(history?.current).toBe(0);
      expect(result.current[0].waveform).toBe(history);

      act(() => {
        result.current[1].cancel();
      });
      expect(result.current[0].waveform).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: originalMediaDevices,
      });
    }
  });

  it("shows autoSendCountdownActive after 650 ms of silence, clears on speech or auto-send off, and pauses without sending on cancel tap", async () => {
    const originalMediaDevices = navigator.mediaDevices;
    const stopTrack = vi.fn();
    const stream = {
      getTracks: () => [{ stop: stopTrack }],
      getAudioTracks: () => [{ stop: stopTrack, onended: null }],
    } as unknown as MediaStream;
    const getUserMedia = vi.fn(async () => stream);
    let sample = 128;
    let nextFrame: FrameRequestCallback | undefined;
    let autoSubmitEnabled = true;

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
      frequencyBinCount: 128,
      getByteTimeDomainData: (data: Uint8Array) => data.fill(sample),
      getByteFrequencyData: (data: Uint8Array) => data.fill(0),
      context: { sampleRate: 48_000 },
    } as unknown as AnalyserNode;
    class FakeAudioContext {
      state: AudioContextState = "running";
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      createMediaStreamDestination() {
        return { stream: { getTracks: () => [] }, channelCount: 2, channelCountMode: "max" };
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
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      nextFrame = callback;
      return 1;
    }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.useFakeTimers();

    try {
      const onGap = vi.fn();
      const { result } = renderHook(() => useAudioRecorder());

      await act(async () => {
        await result.current[1].start({
          gapDetection: {
            isEnabled: () => autoSubmitEnabled,
            onGap,
            getSilenceMs: () => 2_000,
          },
        });
      });

      const stepFrame = (advanceMs: number, nextSample: number) => {
        sample = nextSample;
        act(() => {
          vi.advanceTimersByTime(advanceMs);
          nextFrame?.(Date.now());
        });
      };

      // Sustained speech (>= 160 ms)
      stepFrame(0, 160);
      stepFrame(200, 160);
      expect(result.current[0].autoSendCountdownActive).toBeFalsy();

      // Silence < 650 ms: no sign yet
      stepFrame(600, 128);
      expect(result.current[0].autoSendCountdownActive).toBeFalsy();
      expect(onGap).not.toHaveBeenCalled();

      // Silence >= 650 ms: sign appears, not sent yet
      stepFrame(100, 128);
      expect(result.current[0].autoSendCountdownActive).toBe(true);
      expect(onGap).not.toHaveBeenCalled();

      // Speaking again clears the sign and sends nothing
      stepFrame(100, 160);
      expect(result.current[0].autoSendCountdownActive).toBe(false);
      expect(onGap).not.toHaveBeenCalled();

      // Silence >= 650 ms shows sign again; Auto send off hides it
      stepFrame(700, 128);
      expect(result.current[0].autoSendCountdownActive).toBe(true);
      autoSubmitEnabled = false;
      stepFrame(50, 128);
      expect(result.current[0].autoSendCountdownActive).toBe(false);
      expect(onGap).not.toHaveBeenCalled();

      // Auto send back on -> sign returns -> tap cancel pauses recording without sending or losing capture
      autoSubmitEnabled = true;
      stepFrame(50, 128);
      expect(result.current[0].autoSendCountdownActive).toBe(true);

      await act(async () => {
        await result.current[1].cancelAutoSendCountdown?.();
      });
      expect(result.current[0].phase).toBe("paused");
      expect(result.current[0].autoSendCountdownActive).toBe(false);
      expect(result.current[0].waveform).not.toBeNull();
      expect(FakeMediaRecorder.latest?.pause).toHaveBeenCalledOnce();
      expect(onGap).not.toHaveBeenCalled();

      // Resuming after a cancelled countdown keeps recording without immediately auto-sending
      act(() => {
        result.current[1].resume();
      });
      expect(result.current[0].phase).toBe("recording");
      stepFrame(2_500, 128);
      expect(result.current[0].autoSendCountdownActive).toBe(false);
      expect(onGap).not.toHaveBeenCalled();

      act(() => {
        result.current[1].cancel();
      });
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: originalMediaDevices,
      });
    }
  });
});

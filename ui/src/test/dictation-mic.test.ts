/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createChunkedDictationVad, startDictationMic } from "@/lib/dictation-mic";

vi.mock("@/lib/audio-input-devices", () => ({
  acquireAudioInput: vi.fn(async () => ({
    getTracks: () => [{ stop: vi.fn(), onended: null }],
    getAudioTracks: () => [{ stop: vi.fn(), onended: null }],
  })),
  activeInputIdOf: vi.fn(() => "mic-1"),
  listAudioInputDevices: vi.fn(async () => []),
  resolveEffectiveInputId: vi.fn(() => "mic-1"),
  watchAudioInputDevices: vi.fn(() => () => {}),
}));

describe("createChunkedDictationVad (T-1212)", () => {
  it("drops a pure-silence final chunk instead of bypassing VAD on stop", () => {
    const vad = createChunkedDictationVad();
    for (let i = 0; i < 40; i += 1) {
      vad.observe(0.001);
    }
    expect(vad.consumeChunk(true)).toBe(false);
  });

  it("does not count steady noisy room background as speech", () => {
    const vad = createChunkedDictationVad();
    for (let i = 0; i < 60; i += 1) {
      // Steady HVAC/fan noise fluctuating around 0.024-0.030 RMS
      vad.observe(0.025 + (i % 5) * 0.0012);
    }
    expect(vad.consumeChunk(false)).toBe(false);
    for (let i = 0; i < 30; i += 1) {
      vad.observe(0.026 + (i % 4) * 0.001);
    }
    expect(vad.consumeChunk(true)).toBe(false);
  });

  it("keeps a quiet speaker in a quiet room and short final utterances", () => {
    const vad = createChunkedDictationVad();
    // Quiet room floor
    for (let i = 0; i < 10; i += 1) {
      vad.observe(0.0015);
    }
    // Brief quiet spoken word (~120 ms = 3 frames at 40 ms)
    for (let i = 0; i < 3; i += 1) {
      expect(vad.observe(0.016)).toBe(true);
    }
    expect(vad.consumeChunk(true)).toBe(true);
  });

  it("keeps speech in a noisy room and drops trailing noise on the final chunk", () => {
    const vad = createChunkedDictationVad();
    // Chunk 1: noisy room + speech
    for (let i = 0; i < 10; i += 1) {
      vad.observe(0.02);
    }
    for (let i = 0; i < 10; i += 1) {
      vad.observe(0.09);
    }
    expect(vad.consumeChunk(false)).toBe(true);

    // Final chunk: only room noise after speaker stops -> dropped
    for (let i = 0; i < 35; i += 1) {
      vad.observe(0.021);
    }
    expect(vad.consumeChunk(true)).toBe(false);
  });
});

describe("startDictationMic chunked silence gating (T-1212)", () => {
  const originalAudioContext = globalThis.AudioContext;
  const originalMediaRecorder = globalThis.MediaRecorder;
  const originalBlobArrayBuffer = Object.getOwnPropertyDescriptor(Blob.prototype, "arrayBuffer");

  afterEach(() => {
    vi.useRealTimers();
    globalThis.AudioContext = originalAudioContext;
    globalThis.MediaRecorder = originalMediaRecorder;
    if (originalBlobArrayBuffer) {
      Object.defineProperty(Blob.prototype, "arrayBuffer", originalBlobArrayBuffer);
    } else {
      delete (Blob.prototype as { arrayBuffer?: unknown }).arrayBuffer;
    }
  });

  function installFakeMedia(getTimeDomainByte: () => number) {
    // jsdom 20 lacks Blob.prototype.arrayBuffer; real browsers implement it.
    Object.defineProperty(Blob.prototype, "arrayBuffer", {
      configurable: true,
      value: async function arrayBuffer(this: Blob) {
        return new Uint8Array([1, 2, 3, 4]).buffer;
      },
    });
    class FakeAudioContext {
      state = "running";
      createAnalyser() {
        return {
          fftSize: 256,
          frequencyBinCount: 128,
          getByteTimeDomainData(buf: Uint8Array) {
            const val = getTimeDomainByte();
            for (let i = 0; i < buf.length; i += 1) {
              buf[i] = i % 2 === 0 ? 128 + val : 128 - val;
            }
          },
          getByteFrequencyData(buf: Uint8Array) {
            buf.fill(0);
          },
        };
      }
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      createMediaStreamDestination() {
        return { stream: {} };
      }
      close = vi.fn().mockResolvedValue(undefined);
    }

    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state: "inactive" | "recording" = "inactive";
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstart: (() => void) | null = null;
      onstop: (() => void) | null = null;

      start() {
        this.state = "recording";
        this.onstart?.();
      }
      stop() {
        if (this.state !== "recording") return;
        this.state = "inactive";
        const data = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" });
        this.ondataavailable?.({ data });
        this.onstop?.();
      }
    }

    globalThis.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    globalThis.MediaRecorder = FakeMediaRecorder as unknown as typeof MediaRecorder;
  }

  it("uploads a voiced chunk and drops the silent trailing final chunk on stop", async () => {
    vi.useFakeTimers();
    let amplitudeByte = 30; // ~0.23 RMS (voiced)
    installFakeMedia(() => amplitudeByte);

    const uploaded: string[] = [];
    const mic = await startDictationMic({
      mode: "chunked",
      chunkMs: 2_000,
      onChunk: (b64) => uploaded.push(b64),
    });

    // Chunk 1: 2 s of speech -> cycles and uploads chunk 1.
    await vi.advanceTimersByTimeAsync(2_050);
    expect(uploaded).toHaveLength(1);

    // Final chunk: 1.5 s of silence before Auto-send / Stop -> must NOT upload a silent chunk.
    amplitudeByte = 0;
    await vi.advanceTimersByTimeAsync(1_500);
    await mic.stop();
    await vi.advanceTimersByTimeAsync(50);

    expect(uploaded).toHaveLength(1);
  });

  it("still uploads the final chunk when speech occurs right before stop", async () => {
    vi.useFakeTimers();
    let amplitudeByte = 0;
    installFakeMedia(() => amplitudeByte);

    const uploaded: string[] = [];
    const mic = await startDictationMic({
      mode: "chunked",
      chunkMs: 3_500,
      onChunk: (b64) => uploaded.push(b64),
    });

    // Quiet floor, then brief speech right before Stop.
    await vi.advanceTimersByTimeAsync(200);
    amplitudeByte = 12; // ~0.09 RMS
    await vi.advanceTimersByTimeAsync(160);
    await mic.stop();
    await vi.advanceTimersByTimeAsync(50);

    expect(uploaded).toHaveLength(1);
  });
});

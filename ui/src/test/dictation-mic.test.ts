/** @vitest-environment jsdom */

import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as DictationMicMod from "@/lib/dictation-mic";
const { createChunkedDictationVad, startDictationMic } = DictationMicMod;
const MAX_PRE_OPEN_CHUNKS = DictationMicMod.MAX_PRE_OPEN_CHUNKS ?? 3;

function resolveWorkletSource(): string {
  if (typeof DictationMicMod.DICTATION_MIC_WORKLET_SRC === "string") {
    return DictationMicMod.DICTATION_MIC_WORKLET_SRC;
  }
  // Fallback used when running red-at-base against older dictation-mic.ts where the worklet source wasn't exported.
  const src = fs.readFileSync(path.resolve(__dirname, "../lib/dictation-mic.ts"), "utf8");
  const match = src.match(/const DICTATION_MIC_WORKLET_SRC = \/\* js \*\/ `([\s\S]*?)`;/);
  if (!match) throw new Error("Could not extract DICTATION_MIC_WORKLET_SRC");
  return match[1]
    .replace(/\$\{MIC_GATE_OPEN_FACTOR\}/g, "2.5")
    .replace(/\$\{MIC_GATE_OPEN_MARGIN\}/g, "0.0025")
    .replace(/\$\{MIC_GATE_HOLD_SAMPLES\}/g, String(Math.round(16_000 * 0.8)));
}

function loadRealRecordedPcm16(): Int16Array {
  const wavPath = path.resolve(__dirname, "../../../scripts/voice-smoke/request.wav");
  const buf = fs.readFileSync(wavPath);
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    offset += 8;
    if (id === "data") {
      const sampleCount = Math.floor(Math.min(size, buf.length - offset) / 2);
      const out = new Int16Array(sampleCount);
      for (let i = 0; i < sampleCount; i += 1) {
        out[i] = buf.readInt16LE(offset + i * 2);
      }
      return out;
    }
    offset += size + (size % 2);
  }
  throw new Error("Could not find data chunk in request.wav");
}

function instantiateWorkletProcessor(): {
  feedFloat32: (samples: Float32Array) => void;
  emitted: Int16Array[];
} {
  const emitted: Int16Array[] = [];
  let RegisteredCtor: (new () => { process(inputs: Float32Array[][]): boolean }) | null = null;
  class FakeAudioWorkletProcessor {
    port = {
      postMessage: (msg: { pcm16?: ArrayBuffer }) => {
        if (msg?.pcm16) {
          emitted.push(new Int16Array(msg.pcm16.slice(0)));
        }
      },
    };
  }
  const registerProcessor = (_name: string, ctor: new () => { process(inputs: Float32Array[][]): boolean }) => {
    RegisteredCtor = ctor;
  };
  const factory = new Function("AudioWorkletProcessor", "registerProcessor", resolveWorkletSource());
  factory(FakeAudioWorkletProcessor, registerProcessor);
  if (!RegisteredCtor) {
    throw new Error("DictationMicProcessor did not register");
  }
  const instance = new (RegisteredCtor as new () => { process(inputs: Float32Array[][]): boolean })();
  return {
    emitted,
    feedFloat32(samples: Float32Array) {
      // Feed in standard 128-sample Web Audio render quanta.
      for (let i = 0; i < samples.length; i += 128) {
        instance.process([[samples.subarray(i, Math.min(i + 128, samples.length))]]);
      }
    },
  };
}

function frameRmsInt16(frame: Int16Array): number {
  let sumSq = 0;
  for (let i = 0; i < frame.length; i += 1) {
    const v = frame[i] / 32768;
    sumSq += v * v;
  }
  return frame.length ? Math.sqrt(sumSq / frame.length) : 0;
}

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

  it("captures chunked audio from click time in auto mode, caps pre-open chunks (drops oldest), and discards on live/cancel", async () => {
    vi.useFakeTimers();
    const realPcm = loadRealRecordedPcm16();
    // Feed real RMS from request.wav slices as time advances from t=0 ms.
    let timeMs = 0;
    const sampleByteForNow = () => {
      const idx = Math.min(realPcm.length - 1024, Math.floor((timeMs / 1000) * 16_000));
      const rms = frameRmsInt16(realPcm.subarray(Math.max(0, idx), Math.max(0, idx) + 1024));
      return Math.min(127, Math.round(rms * 128));
    };

    let recorderSeq = 0;
    Object.defineProperty(Blob.prototype, "arrayBuffer", {
      configurable: true,
      value: async function arrayBuffer(this: Blob) {
        return new Uint8Array([this.size, 1, 2, 3]).buffer;
      },
    });
    class FakeAudioContext {
      state = "running";
      createAnalyser() {
        return {
          fftSize: 256,
          frequencyBinCount: 128,
          getByteTimeDomainData(buf: Uint8Array) {
            const val = sampleByteForNow();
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
    class SequencedMediaRecorder {
      static isTypeSupported = () => true;
      state: "inactive" | "recording" = "inactive";
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstart: (() => void) | null = null;
      onstop: (() => void) | null = null;
      private readonly seq = ++recorderSeq;
      start() {
        this.state = "recording";
        this.onstart?.();
      }
      stop() {
        if (this.state !== "recording") return;
        this.state = "inactive";
        const data = new Blob([new Uint8Array(this.seq)], { type: "audio/webm" });
        this.ondataavailable?.({ data });
        this.onstop?.();
      }
    }
    globalThis.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    globalThis.MediaRecorder = SequencedMediaRecorder as unknown as typeof MediaRecorder;

    // 1) Slow connect (> MAX_PRE_OPEN_CHUNKS cycles) -> drops oldest pre-open chunk, keeps newest, flushes on selectMode("chunked").
    const uploaded: number[] = [];
    const mic = await startDictationMic({
      mode: "auto",
      chunkMs: 1_500,
      onChunk: (b64) => {
        const bytes = Buffer.from(b64, "base64");
        uploaded.push(bytes[0]);
      },
    });
    for (let i = 0; i < MAX_PRE_OPEN_CHUNKS + 2; i += 1) {
      timeMs = 256; // voiced slice of request.wav
      await vi.advanceTimersByTimeAsync(1_550);
    }
    // Nothing uploaded while mode is still unresolved ("auto").
    expect(uploaded).toEqual([]);
    mic.selectMode?.("chunked", { chunkMs: 1_500 });
    expect(uploaded).toHaveLength(MAX_PRE_OPEN_CHUNKS);
    // Dropped oldest (1, 2), kept newest (3, 4, 5).
    expect(uploaded).toEqual([3, 4, 5]);
    await mic.stop({ discard: true });

    // 2) Live mode selection discards pre-open chunked blobs without uploading anything.
    const uploadedLive: string[] = [];
    const micLive = await startDictationMic({
      mode: "auto",
      chunkMs: 1_500,
      onChunk: (b64) => uploadedLive.push(b64),
    });
    timeMs = 256;
    await vi.advanceTimersByTimeAsync(1_600);
    micLive.selectMode?.("live");
    await micLive.stop();
    expect(uploadedLive).toEqual([]);
  });
});

describe("DictationMicProcessor noise-gate pre-roll with real recorded PCM (T-1212)", () => {
  it("preserves the first word onset from 0 ms in scripts/voice-smoke/request.wav and closes on trailing room noise", () => {
    const realPcm = loadRealRecordedPcm16();
    const speechFloat = new Float32Array(realPcm.length);
    for (let i = 0; i < realPcm.length; i += 1) {
      speechFloat[i] = realPcm[i] / 32768;
    }

    // Build 2.5 s of real room tone sampled from the quiet tail of request.wav (~0.0014 RMS).
    const quietTail = speechFloat.subarray(realPcm.length - 1024);
    const trailingSilence = new Float32Array(16_000 * 2.5);
    for (let i = 0; i < trailingSilence.length; i += 1) {
      trailingSilence[i] = quietTail[i % quietTail.length];
    }

    const fullInput = new Float32Array(speechFloat.length + trailingSilence.length);
    fullInput.set(speechFloat, 0);
    fullInput.set(trailingSilence, speechFloat.length);

    const proc = instantiateWorkletProcessor();
    proc.feedFloat32(fullInput);

    // Frames 0..7 (0..512 ms) cover the quiet leading onset (frames 0..1) and the full first word (frames 2..7).
    // With pre-roll, frames 0 and 1 (below 0.0125 RMS) MUST be preserved unmuted right before frame 2 opens the gate.
    expect(proc.emitted.length).toBeGreaterThan(48);
    expect(frameRmsInt16(proc.emitted[0])).toBeGreaterThan(0.0015);
    expect(frameRmsInt16(proc.emitted[1])).toBeGreaterThan(0.001);
    expect(frameRmsInt16(proc.emitted[2])).toBeGreaterThan(0.02);
    expect(frameRmsInt16(proc.emitted[4])).toBeGreaterThan(0.25);

    // Verify exact PCM16 preservation of the first 512 ms (8 frames = 8192 samples) within ±1 LSB.
    for (let f = 0; f < 8; f += 1) {
      for (let s = 0; s < 1024; s += 1) {
        const expected = realPcm[f * 1024 + s];
        const actual = proc.emitted[f][s];
        expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);
      }
    }

    // After speech ends (~3.0 s) + 800 ms hold + 192 ms pre-roll, trailing room noise MUST be strictly zeroed out.
    const lateFrames = proc.emitted.slice(-10);
    expect(lateFrames.length).toBe(10);
    for (const frame of lateFrames) {
      expect(frameRmsInt16(frame)).toBe(0);
    }
  });

  it("never lets steady room noise through on silence", () => {
    const realPcm = loadRealRecordedPcm16();
    // Scale the real quiet floor up to ~0.008 RMS (audible room noise, still below gate openLevel 0.0125).
    const quietTail = realPcm.subarray(realPcm.length - 1024);
    const scale = 0.008 / Math.max(0.0005, frameRmsInt16(quietTail));
    const roomNoise = new Float32Array(16_000 * 2);
    for (let i = 0; i < roomNoise.length; i += 1) {
      roomNoise[i] = Math.max(-0.02, Math.min(0.02, (quietTail[i % quietTail.length] / 32768) * scale));
    }

    const proc = instantiateWorkletProcessor();
    proc.feedFloat32(roomNoise);

    expect(proc.emitted.length).toBeGreaterThan(20);
    for (const frame of proc.emitted) {
      expect(frameRmsInt16(frame)).toBe(0);
    }
  });
});

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AUDIO_SILENCE_SAMPLE_RATE,
  AUDIO_SILENCE_TAIL_PAD_MS,
  analyzePcm16Silence,
  encodePcm16Wav,
  prepareAudioForTranscription,
} from "./audio-silence.js";

function makeSinePcm16(
  durationMs: number,
  amplitude: number,
  freqHz = 440,
  sampleRate = AUDIO_SILENCE_SAMPLE_RATE,
): Buffer {
  const sampleCount = Math.round((durationMs / 1_000) * sampleRate);
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude;
    const clamped = Math.max(-1, Math.min(1, sample));
    buf.writeInt16LE(Math.round(clamped * 32_767), i * 2);
  }
  return buf;
}

/** Deterministic pseudo-random stationary noise (LCG) with target RMS amplitude. */
function makeNoisePcm16(
  durationMs: number,
  targetRms: number,
  seed = 1337,
  sampleRate = AUDIO_SILENCE_SAMPLE_RATE,
): Buffer {
  const sampleCount = Math.round((durationMs / 1_000) * sampleRate);
  const buf = Buffer.alloc(sampleCount * 2);
  let state = seed >>> 0;
  // Uniform [-1, 1] has RMS = 1 / sqrt(3) ≈ 0.57735, so scale by targetRms * sqrt(3).
  const scale = targetRms * Math.sqrt(3);
  for (let i = 0; i < sampleCount; i += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    const u = (state / 0xffff_ffff) * 2 - 1;
    const clamped = Math.max(-1, Math.min(1, u * scale));
    buf.writeInt16LE(Math.round(clamped * 32_767), i * 2);
  }
  return buf;
}

function mixPcm16(a: Buffer, b: Buffer): Buffer {
  const len = Math.min(a.byteLength, b.byteLength);
  const out = Buffer.alloc(len);
  for (let off = 0; off < len; off += 2) {
    const sum = a.readInt16LE(off) + b.readInt16LE(off);
    out.writeInt16LE(Math.max(-32_768, Math.min(32_767, sum)), off);
  }
  return out;
}

describe("analyzePcm16Silence (T-1212)", () => {
  it("flags pure digital silence as no-speech", () => {
    const silence = Buffer.alloc(AUDIO_SILENCE_SAMPLE_RATE * 2 * 2); // 2 s
    const res = analyzePcm16Silence(silence);
    expect(res.kind).toBe("silence");
    expect(res.durationMs).toBe(2_000);
  });

  it("trims trailing silence on a recording ending in 2 s of silence while preserving the end pad", () => {
    const speech = makeSinePcm16(1_200, 0.14);
    const trailingSilence = Buffer.alloc(AUDIO_SILENCE_SAMPLE_RATE * 2 * 2); // 2 s
    const res = analyzePcm16Silence(Buffer.concat([speech, trailingSilence]));
    expect(res.kind).toBe("trim");
    if (res.kind === "trim") {
      expect(res.durationMs).toBe(3_200);
      expect(res.trimEndMs).toBe(1_200 + AUDIO_SILENCE_TAIL_PAD_MS);
      expect(res.trimmedMs).toBe(2_000 - AUDIO_SILENCE_TAIL_PAD_MS);
    }
  });

  it("does not count steady room noise (noisy room) as speech", () => {
    for (const roomRms of [0.012, 0.025, 0.04]) {
      const noisyRoom = makeNoisePcm16(2_500, roomRms, 42);
      const res = analyzePcm16Silence(noisyRoom);
      expect(res.kind, `roomRms=${roomRms}`).toBe("silence");
    }
  });

  it("keeps a quiet speaker in a quiet room instead of dropping them as silence", () => {
    const quietRoom = makeNoisePcm16(400, 0.0012, 7);
    const quietSpeech = makeSinePcm16(1_000, 0.018); // ~0.0127 RMS
    const res = analyzePcm16Silence(Buffer.concat([quietRoom, quietSpeech]));
    expect(res.kind).toBe("original");
  });

  it("trims trailing background noise after speech in a noisy room", () => {
    const speechPlusNoise = mixPcm16(makeSinePcm16(1_400, 0.16), makeNoisePcm16(1_400, 0.02, 11));
    const trailingNoise = makeNoisePcm16(2_000, 0.02, 22);
    const res = analyzePcm16Silence(Buffer.concat([speechPlusNoise, trailingNoise]));
    expect(res.kind).toBe("trim");
    if (res.kind === "trim") {
      expect(res.trimEndMs).toBeGreaterThanOrEqual(1_400);
      expect(res.trimEndMs).toBeLessThanOrEqual(1_400 + AUDIO_SILENCE_TAIL_PAD_MS + 40);
      expect(res.trimmedMs).toBeGreaterThanOrEqual(1_600);
    }
  });

  it("ignores an isolated 20 ms mic click inside silence", () => {
    const pre = Buffer.alloc(AUDIO_SILENCE_SAMPLE_RATE * 2); // 1 s
    const click = makeSinePcm16(20, 0.3);
    const post = Buffer.alloc(AUDIO_SILENCE_SAMPLE_RATE * 2); // 1 s
    const res = analyzePcm16Silence(Buffer.concat([pre, click, post]));
    expect(res.kind).toBe("silence");
  });

  it("leaves audio untouched when speech runs close to the end", () => {
    const speech = makeSinePcm16(1_600, 0.12);
    const briefTail = Buffer.alloc(Math.round(AUDIO_SILENCE_SAMPLE_RATE * 0.3) * 2); // 300 ms
    const res = analyzePcm16Silence(Buffer.concat([speech, briefTail]));
    expect(res.kind).toBe("original");
  });

  it("trims trailing silence on a 3-minute continuous voice note instead of dropping it as silence", () => {
    // 178 s of continuous moderate speech (amplitude 0.125 -> ~0.088 RMS) + 2 s trailing silence
    const speech = makeSinePcm16(178_000, 0.125);
    const tail = Buffer.alloc(AUDIO_SILENCE_SAMPLE_RATE * 2 * 2);
    const res = analyzePcm16Silence(Buffer.concat([speech, tail]));
    expect(res.kind).toBe("trim");
    if (res.kind === "trim") {
      expect(res.trimEndMs).toBeGreaterThanOrEqual(178_000);
      expect(res.trimEndMs).toBeLessThanOrEqual(178_000 + AUDIO_SILENCE_TAIL_PAD_MS + 40);
      expect(res.trimmedMs).toBeGreaterThanOrEqual(1_700);
    }
  });

  it("keeps continuous uninterrupted moderate speech with zero pauses instead of dropping it", () => {
    const speech = makeSinePcm16(10_000, 0.125);
    const res = analyzePcm16Silence(speech);
    expect(res.kind).toBe("original");
  });
});

describe("prepareAudioForTranscription (T-1212)", () => {
  it("trims trailing silence from a WAV recording ending in 2 s of silence", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "audio-silence-"));
    try {
      const wavPath = path.join(dir, "ends-in-silence.wav");
      const rawPcm = Buffer.concat([
        makeSinePcm16(1_000, 0.16),
        Buffer.alloc(AUDIO_SILENCE_SAMPLE_RATE * 2 * 2), // 2 s trailing silence
      ]);
      const originalWav = encodePcm16Wav(rawPcm);
      await fs.writeFile(wavPath, originalWav);

      const prepared = await prepareAudioForTranscription({ filePath: wavPath, fileName: "ends-in-silence.wav" });
      expect(prepared.kind).toBe("trimmed");
      if (prepared.kind === "trimmed") {
        expect(prepared.mime).toBe("audio/wav");
        expect(prepared.fileName).toBe("ends-in-silence.wav");
        expect(prepared.trimmedMs).toBeGreaterThanOrEqual(1_700);
        expect(prepared.buffer.subarray(0, 4).toString("ascii")).toBe("RIFF");
        expect(prepared.buffer.subarray(8, 12).toString("ascii")).toBe("WAVE");
        expect(prepared.buffer.byteLength).toBeLessThan(originalWav.byteLength / 2);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("marks a real pure-silence WAV recording as silence so the provider is skipped", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "audio-silence-"));
    try {
      const wavPath = path.join(dir, "pure-silence.wav");
      const silenceWav = encodePcm16Wav(Buffer.alloc(AUDIO_SILENCE_SAMPLE_RATE * 2 * 2));
      await fs.writeFile(wavPath, silenceWav);

      const prepared = await prepareAudioForTranscription({ filePath: wavPath, fileName: "pure-silence.wav" });
      expect(prepared.kind).toBe("silence");
      if (prepared.kind === "silence") {
        expect(prepared.durationMs).toBe(2_000);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("fails open to original audio when ffmpeg fails or is unavailable", async () => {
    const prepared = await prepareAudioForTranscription({
      filePath: "/nonexistent/clip.webm",
      decodePcm16: async () => {
        throw new Error("spawn ffmpeg ENOENT");
      },
    });
    expect(prepared).toEqual({ kind: "original", fallbackReason: "ffmpeg_error" });
  });
});

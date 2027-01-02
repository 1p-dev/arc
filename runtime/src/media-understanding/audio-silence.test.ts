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
  splitDictationPcm16,
  tryDecodePcm16WavBuffer,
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

  it("never drops real speech (single take and 3-minute continuous speech) and trims trailing silence on it", async () => {
    // Repo's own 3.1 s spoken English fixture ("Please say the word banana three times", 16 kHz mono PCM16).
    const fixturePath = path.resolve(import.meta.dirname, "../../../scripts/voice-smoke/request.wav");
    const fixtureWav = await fs.readFile(fixturePath);
    const parsed = tryDecodePcm16WavBuffer(fixtureWav);
    expect(parsed).not.toBeNull();
    const speechPcm = parsed!.pcm16;
    const sampleRate = parsed!.sampleRate;
    const speechMs = Math.round((speechPcm.byteLength / 2 / sampleRate) * 1_000);
    expect(speechMs).toBeGreaterThan(2_500);

    // 1) Short real speech clip as-is -> never silence.
    const asIs = await prepareAudioForTranscription({ filePath: fixturePath, fileName: "request.wav" });
    expect(asIs.kind).not.toBe("silence");

    // 2) Short real speech + 2 s trailing silence -> trims silence and keeps full spoken phrase + pad.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "audio-silence-speech-"));
    try {
      const tail2s = Buffer.alloc(sampleRate * 2 * 2);
      const withTailPath = path.join(dir, "speech-with-tail.wav");
      await fs.writeFile(withTailPath, encodePcm16Wav(Buffer.concat([speechPcm, tail2s]), sampleRate));
      const trimmed = await prepareAudioForTranscription({ filePath: withTailPath, fileName: "speech-with-tail.wav" });
      expect(trimmed.kind).toBe("trimmed");
      if (trimmed.kind === "trimmed") {
        expect(trimmed.trimmedMs).toBeGreaterThanOrEqual(1_600);
        expect(trimmed.durationMs - trimmed.trimmedMs).toBeGreaterThanOrEqual(speechMs - 200);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }

    // 3) ~3-minute continuous real speech (no long pauses) -> never silence; trims 2 s trailing silence cleanly.
    const repeats = Math.ceil(180_000 / speechMs);
    const longSpeechPcm = Buffer.concat(Array.from({ length: repeats }, () => speechPcm));
    const longAsIs = analyzePcm16Silence(longSpeechPcm, sampleRate);
    expect(longAsIs.kind).not.toBe("silence");

    const longWithTail = analyzePcm16Silence(
      Buffer.concat([longSpeechPcm, Buffer.alloc(sampleRate * 2 * 2)]),
      sampleRate,
    );
    expect(longWithTail.kind).toBe("trim");
    if (longWithTail.kind === "trim") {
      expect(longWithTail.trimmedMs).toBeGreaterThanOrEqual(1_600);
      expect(longWithTail.trimEndMs).toBeGreaterThanOrEqual(repeats * speechMs - 200);
    }
  });
});

describe("splitDictationPcm16", () => {
  const bytesPerMs = (AUDIO_SILENCE_SAMPLE_RATE * 2) / 1_000;
  const silenceMs = (ms: number) => Buffer.alloc(Math.round(ms * bytesPerMs));

  async function loadRealLibriSpeechPcm16(): Promise<Buffer> {
    const wavPath = path.resolve(import.meta.dirname, "./test-fixtures/librispeech-6930-76324-0013.wav");
    const parsed = tryDecodePcm16WavBuffer(await fs.readFile(wavPath));
    expect(parsed).not.toBeNull();
    expect(parsed!.sampleRate).toBe(AUDIO_SILENCE_SAMPLE_RATE);
    return parsed!.pcm16;
  }

  it("splits A, 1 s pause, A, 1 s pause, B at every earliest pause and preserves every sample byte-for-byte", async () => {
    const speechA = await loadRealLibriSpeechPcm16(); // 4.04 s real speech (> 2.5 s)
    const speechB = speechA.subarray(0, Math.round(2_000 * bytesPerMs)); // 2.0 s (>= 1 s speech)
    const joined = Buffer.concat([speechA, silenceMs(1_000), speechA, silenceMs(1_000), speechB]);

    const { parts, rest } = splitDictationPcm16(joined);
    expect(parts).toHaveLength(2);
    expect(Buffer.concat([...parts, rest]).equals(joined)).toBe(true);
    // Each settled part holds one uncut copy of A (~4.04 s + half pause ~= 4.5 s) and never exceeds 20 s.
    for (const part of parts) {
      expect(part.byteLength).toBeGreaterThanOrEqual(Math.round(3_800 * bytesPerMs));
      expect(part.byteLength).toBeLessThanOrEqual(Math.round(5_200 * bytesPerMs));
    }
    expect(rest.byteLength).toBeGreaterThanOrEqual(Math.round(1_800 * bytesPerMs));

    // Odd trailing bytes (not aligned to a 20 ms frame) remain in rest with zero bytes dropped.
    const withOddTail = Buffer.concat([joined, Buffer.from([1, 2, 3, 4, 5, 6])]);
    const oddRes = splitDictationPcm16(withOddTail);
    expect(Buffer.concat([...oddRes.parts, oddRes.rest]).equals(withOddTail)).toBe(true);
  });

  it("keeps a short (< 1 s) voiced rest open after a pause, while splitting when the rest is pure silence", async () => {
    const speechA = await loadRealLibriSpeechPcm16();
    const shortRest = makeSinePcm16(400, 0.14);
    const withShortRest = Buffer.concat([speechA, silenceMs(800), shortRest]);
    const held = splitDictationPcm16(withShortRest);
    expect(held.parts).toHaveLength(0);
    expect(held.rest.equals(withShortRest)).toBe(true);

    const withSilentRest = Buffer.concat([speechA, silenceMs(1_000)]);
    const splitSilent = splitDictationPcm16(withSilentRest);
    expect(splitSilent.parts).toHaveLength(1);
    expect(Buffer.concat([...splitSilent.parts, splitSilent.rest]).equals(withSilentRest)).toBe(true);
    expect(analyzePcm16Silence(splitSilent.rest).kind).toBe("silence");
  });

  it("respects the 500 ms pause minimum and 2.5 s minimum part length", () => {
    const tone = makeSinePcm16(3_000, 0.14);
    const briefPause = Buffer.concat([tone, silenceMs(300), tone]);
    expect(splitDictationPcm16(briefPause).parts).toHaveLength(0);

    const qualifyingPause = Buffer.concat([tone, silenceMs(600), tone]);
    const split = splitDictationPcm16(qualifyingPause);
    expect(split.parts).toHaveLength(1);
    expect(Buffer.concat([...split.parts, split.rest]).equals(qualifyingPause)).toBe(true);

    const shortFirst = makeSinePcm16(1_500, 0.14);
    const second = makeSinePcm16(2_000, 0.14);
    // Midpoint of [1.5 s, 2.5 s] is 2.0 s (< 2.5 s minimum).
    expect(splitDictationPcm16(Buffer.concat([shortFirst, silenceMs(1_000), second])).parts).toHaveLength(0);
  });

  it("holds noisy speech (< 12 dB over room floor) together under 20 s and splits at the quietest window past 20 s", async () => {
    const speechA = await loadRealLibriSpeechPcm16();
    const cleanPair = Buffer.concat([speechA, silenceMs(1_000), speechA]);
    const noisyPair = mixPcm16(cleanPair, makeNoisePcm16(cleanPair.byteLength / bytesPerMs, 0.025, 99));
    // Under 20 s in loud room noise: never splits early inside soft syllables.
    const underCap = splitDictationPcm16(noisyPair);
    expect(underCap.parts).toHaveLength(0);
    expect(underCap.rest.equals(noisyPair)).toBe(true);

    // Past 20 s in loud room noise with a real pause at ~15 s: splits in [12 s, 20 s] near the quietest spot.
    const longClean = Buffer.concat([makeSinePcm16(15_000, 0.08), silenceMs(800), makeSinePcm16(6_200, 0.08)]);
    const longNoisy = mixPcm16(longClean, makeNoisePcm16(longClean.byteLength / bytesPerMs, 0.025, 101));
    const capped = splitDictationPcm16(longNoisy);
    expect(capped.parts).toHaveLength(1);
    expect(Buffer.concat([...capped.parts, capped.rest]).equals(longNoisy)).toBe(true);
    const splitMs = capped.parts[0].byteLength / bytesPerMs;
    expect(splitMs).toBeGreaterThanOrEqual(14_800);
    expect(splitMs).toBeLessThanOrEqual(16_000);
    expect(capped.parts[0].byteLength).toBeLessThanOrEqual(20_000 * bytesPerMs);
  });

  it("cuts inside a pause at 19.2 s when 20 s passes without a 500 ms early pause", () => {
    // 19.0 s continuous speech + 400 ms pause (19.0..19.4 s, under the 500 ms early-pause threshold) + 1.6 s speech.
    const longSpeech = Buffer.concat([makeSinePcm16(19_000, 0.14), silenceMs(400), makeSinePcm16(1_600, 0.14)]);
    const { parts, rest } = splitDictationPcm16(longSpeech);
    expect(parts).toHaveLength(1);
    expect(Buffer.concat([...parts, rest]).equals(longSpeech)).toBe(true);
    const splitMs = parts[0].byteLength / bytesPerMs;
    expect(splitMs).toBeGreaterThanOrEqual(19_000);
    expect(splitMs).toBeLessThanOrEqual(19_400);
    expect(parts[0].byteLength).toBeLessThanOrEqual(20_000 * bytesPerMs);
  });
});

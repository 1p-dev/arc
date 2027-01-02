import fs from "node:fs/promises";
import path from "node:path";
import { runFfmpegBuffer, type MediaExecOptions } from "../media/ffmpeg-exec.js";

export const AUDIO_SILENCE_SAMPLE_RATE = 16_000;
export const AUDIO_SILENCE_FRAME_MS = 20;

export const AUDIO_SILENCE_MIN_SPEECH_RMS = 0.008;
export const AUDIO_SILENCE_NOISE_MULTIPLIER = 2.0;
export const AUDIO_SILENCE_NOISE_MARGIN = 0.003;
export const AUDIO_SILENCE_MAX_NOISE_FLOOR = 0.045;
export const AUDIO_SILENCE_MIN_VOICED_FRAMES = 3;
export const AUDIO_SILENCE_MIN_CONSECUTIVE_FRAMES = 2;
export const AUDIO_SILENCE_TAIL_PAD_MS = 250;
export const AUDIO_SILENCE_MIN_TRIM_MS = 400;
export const AUDIO_SILENCE_FFMPEG_TIMEOUT_MS = 10_000;
/** Leave headroom under the 25 MB Groq / OpenAI / proxy upload cap. */
export const MAX_TRIMMED_WAV_BYTES = 20 * 1024 * 1024;

export type AudioSilenceAnalysis =
  | {
      kind: "silence";
      durationMs: number;
      noiseFloor: number;
      speechThreshold: number;
    }
  | {
      kind: "trim";
      durationMs: number;
      trimEndMs: number;
      trimmedMs: number;
      noiseFloor: number;
      speechThreshold: number;
    }
  | {
      kind: "original";
      durationMs: number;
      noiseFloor: number;
      speechThreshold: number;
    };

export type PreparedTranscriptionAudio =
  | {
      kind: "silence";
      durationMs: number;
    }
  | {
      kind: "trimmed";
      buffer: Buffer;
      mime: "audio/wav";
      fileName: string;
      durationMs: number;
      trimmedMs: number;
    }
  | {
      kind: "original";
      durationMs?: number;
      fallbackReason?: "ffmpeg_error" | "too_large";
    };

/**
 * Wrap mono 16-bit signed little-endian PCM in a minimal 44-byte RIFF/WAVE header.
 */
export function encodePcm16Wav(pcm16: Buffer, sampleRate = AUDIO_SILENCE_SAMPLE_RATE): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = pcm16.byteLength - (pcm16.byteLength % 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM subchunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcm16.subarray(0, dataSize)]);
}

/**
 * Parse a standard uncompressed 16-bit PCM RIFF/WAVE buffer directly in memory
 * (downmixing multi-channel WAV to mono) so WAV files work with zero subprocess
 * overhead even when `ffmpeg` is absent. Returns `null` for non-WAV or non-PCM16.
 */
export function tryDecodePcm16WavBuffer(buffer: Buffer): { pcm16: Buffer; sampleRate: number } | null {
  if (buffer.byteLength < 44) {
    return null;
  }
  if (buffer.subarray(0, 4).toString("ascii") !== "RIFF" || buffer.subarray(8, 12).toString("ascii") !== "WAVE") {
    return null;
  }
  let audioFormat: number | undefined;
  let numChannels: number | undefined;
  let sampleRate: number | undefined;
  let bitsPerSample: number | undefined;
  let dataSlice: Buffer | undefined;

  let offset = 12;
  while (offset + 8 <= buffer.byteLength) {
    const chunkId = buffer.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(buffer.byteLength, dataStart + chunkSize);
    if (chunkId === "fmt " && chunkSize >= 16 && dataStart + 16 <= buffer.byteLength) {
      audioFormat = buffer.readUInt16LE(dataStart);
      numChannels = buffer.readUInt16LE(dataStart + 2);
      sampleRate = buffer.readUInt32LE(dataStart + 4);
      bitsPerSample = buffer.readUInt16LE(dataStart + 14);
    } else if (chunkId === "data") {
      dataSlice = buffer.subarray(dataStart, dataEnd);
    }
    // Chunks are word-aligned (padded to even byte boundary).
    offset = dataStart + chunkSize + (chunkSize % 2);
  }

  if (
    audioFormat !== 1 ||
    bitsPerSample !== 16 ||
    !numChannels ||
    numChannels < 1 ||
    numChannels > 8 ||
    !sampleRate ||
    sampleRate < 8_000 ||
    sampleRate > 96_000 ||
    !dataSlice
  ) {
    return null;
  }

  if (numChannels === 1) {
    const evenLen = dataSlice.byteLength - (dataSlice.byteLength % 2);
    return { pcm16: dataSlice.subarray(0, evenLen), sampleRate };
  }

  const frameBytes = numChannels * 2;
  const totalFrames = Math.floor(dataSlice.byteLength / frameBytes);
  const mono = Buffer.alloc(totalFrames * 2);
  for (let i = 0; i < totalFrames; i += 1) {
    let sum = 0;
    for (let ch = 0; ch < numChannels; ch += 1) {
      sum += dataSlice.readInt16LE(i * frameBytes + ch * 2);
    }
    const avg = Math.round(sum / numChannels);
    mono.writeInt16LE(Math.max(-32_768, Math.min(32_767, avg)), i * 2);
  }
  return { pcm16: mono, sampleRate };
}

/**
 * Analyze mono PCM16 audio for pure silence or trailing silence using a
 * noise-floor-aware speech threshold.
 *
 * - Steady room noise (fan, HVAC) raises `noiseFloor` (15th-percentile frame RMS),
 *   preventing ambient noise from counting as speech.
 * - A quiet speaker in a quiet room clears `AUDIO_SILENCE_MIN_SPEECH_RMS` (~-42 dBFS)
 *   without being dropped as silence.
 * - Continuous loud speech caps `noiseFloor` at `AUDIO_SILENCE_MAX_NOISE_FLOOR`
 *   so speech filling an entire short chunk is never misclassified as noise.
 */
export function analyzePcm16Silence(pcm16: Buffer, sampleRate = AUDIO_SILENCE_SAMPLE_RATE): AudioSilenceAnalysis {
  const samplesPerFrame = Math.max(1, Math.round((sampleRate * AUDIO_SILENCE_FRAME_MS) / 1_000));
  const bytesPerFrame = samplesPerFrame * 2;
  const frameCount = Math.floor(pcm16.byteLength / bytesPerFrame);
  const durationMs = Math.round((pcm16.byteLength / 2 / sampleRate) * 1_000);
  if (frameCount <= 0) {
    return {
      kind: "original",
      durationMs,
      noiseFloor: 0,
      speechThreshold: AUDIO_SILENCE_MIN_SPEECH_RMS,
    };
  }

  const rmsValues = new Float64Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const base = frame * bytesPerFrame;
    let sumSq = 0;
    for (let i = 0; i < samplesPerFrame; i += 1) {
      const sample = pcm16.readInt16LE(base + i * 2) / 32_768;
      sumSq += sample * sample;
    }
    rmsValues[frame] = Math.sqrt(sumSq / samplesPerFrame);
  }

  const sorted = rmsValues.toSorted();
  // Sample the quietest ~200 ms (capped at 10% for short clips) so a long
  // continuous voice note ending in 1-2 s of silence still measures the true
  // room floor rather than landing inside speech.
  const floorIndex = Math.min(frameCount - 1, Math.min(Math.floor(frameCount * 0.1), 10));
  const rawFloor = sorted[floorIndex] ?? 0;
  // If even the quietest ~200 ms of the clip exceeds the room-noise ceiling,
  // there is no measurable silence floor (e.g. uninterrupted speech); fail open
  // to the original audio rather than misclassifying continuous speech as silence.
  if (rawFloor > AUDIO_SILENCE_MAX_NOISE_FLOOR) {
    return {
      kind: "original",
      durationMs,
      noiseFloor: AUDIO_SILENCE_MAX_NOISE_FLOOR,
      speechThreshold: Math.max(
        AUDIO_SILENCE_MIN_SPEECH_RMS,
        AUDIO_SILENCE_MAX_NOISE_FLOOR * AUDIO_SILENCE_NOISE_MULTIPLIER + AUDIO_SILENCE_NOISE_MARGIN,
      ),
    };
  }
  const noiseFloor = rawFloor;
  const speechThreshold = Math.max(
    AUDIO_SILENCE_MIN_SPEECH_RMS,
    noiseFloor * AUDIO_SILENCE_NOISE_MULTIPLIER + AUDIO_SILENCE_NOISE_MARGIN,
  );

  let voicedFrames = 0;
  let currentRun = 0;
  let maxRun = 0;
  let lastVoicedFrame = -1;
  for (let frame = 0; frame < frameCount; frame += 1) {
    if ((rmsValues[frame] ?? 0) >= speechThreshold) {
      voicedFrames += 1;
      currentRun += 1;
      if (currentRun > maxRun) {
        maxRun = currentRun;
      }
      if (currentRun >= AUDIO_SILENCE_MIN_CONSECUTIVE_FRAMES) {
        lastVoicedFrame = frame;
      }
    } else {
      currentRun = 0;
    }
  }

  if (
    voicedFrames < AUDIO_SILENCE_MIN_VOICED_FRAMES ||
    maxRun < AUDIO_SILENCE_MIN_CONSECUTIVE_FRAMES ||
    lastVoicedFrame < 0
  ) {
    return {
      kind: "silence",
      durationMs,
      noiseFloor,
      speechThreshold,
    };
  }

  const lastVoicedEndMs = (lastVoicedFrame + 1) * AUDIO_SILENCE_FRAME_MS;
  const trimEndMs = Math.min(durationMs, lastVoicedEndMs + AUDIO_SILENCE_TAIL_PAD_MS);
  const trimmedMs = durationMs - trimEndMs;
  if (trimmedMs >= AUDIO_SILENCE_MIN_TRIM_MS) {
    return {
      kind: "trim",
      durationMs,
      trimEndMs,
      trimmedMs,
      noiseFloor,
      speechThreshold,
    };
  }

  return {
    kind: "original",
    durationMs,
    noiseFloor,
    speechThreshold,
  };
}

export async function decodeAudioFileToPcm16(filePath: string, options?: MediaExecOptions): Promise<Buffer> {
  return await runFfmpegBuffer(
    [
      "-v",
      "error",
      "-i",
      filePath,
      "-vn",
      "-ac",
      "1",
      "-ar",
      String(AUDIO_SILENCE_SAMPLE_RATE),
      "-f",
      "s16le",
      "pipe:1",
    ],
    {
      timeoutMs: options?.timeoutMs ?? AUDIO_SILENCE_FFMPEG_TIMEOUT_MS,
      maxBufferBytes: options?.maxBufferBytes,
      signal: options?.signal,
    },
  );
}

function wavFileNameFor(fileName: string | undefined, filePath: string): string {
  const base = path.basename(fileName?.trim() || filePath, path.extname(fileName?.trim() || filePath));
  return `${base || "audio"}.wav`;
}

/**
 * Inspect an audio file before sending it to a speech-to-text provider:
 * - Pure silence / ambient room noise only -> `{ kind: "silence" }` (caller skips STT).
 * - Speech followed by >= 400 ms trailing silence (after 250 ms safety pad) -> `{ kind: "trimmed" }` WAV.
 * - Speech up to the end, oversized WAV, or ffmpeg error/unavailable -> `{ kind: "original" }` (fail-open).
 */
export async function prepareAudioForTranscription(params: {
  filePath: string;
  fileName?: string;
  decodePcm16?: (filePath: string) => Promise<Buffer>;
}): Promise<PreparedTranscriptionAudio> {
  let pcm16: Buffer | undefined;
  let sampleRate = AUDIO_SILENCE_SAMPLE_RATE;

  // Fast path: parse uncompressed PCM16 WAV directly without spawning ffmpeg.
  if (!params.decodePcm16) {
    try {
      const raw = await fs.readFile(params.filePath);
      const parsed = tryDecodePcm16WavBuffer(raw);
      if (parsed) {
        pcm16 = parsed.pcm16;
        sampleRate = parsed.sampleRate;
      }
    } catch {
      return { kind: "original", fallbackReason: "ffmpeg_error" };
    }
  }

  if (!pcm16) {
    try {
      pcm16 = await (params.decodePcm16 ?? decodeAudioFileToPcm16)(params.filePath);
    } catch {
      return { kind: "original", fallbackReason: "ffmpeg_error" };
    }
  }

  const minFrameBytes = Math.max(1, Math.round((sampleRate * AUDIO_SILENCE_FRAME_MS) / 1_000)) * 2;
  if (pcm16.byteLength < minFrameBytes) {
    return { kind: "original", fallbackReason: "ffmpeg_error" };
  }

  const analysis = analyzePcm16Silence(pcm16, sampleRate);
  if (analysis.kind === "silence") {
    return { kind: "silence", durationMs: analysis.durationMs };
  }
  if (analysis.kind === "trim") {
    const keepSamples = Math.min(
      Math.floor(pcm16.byteLength / 2),
      Math.round((analysis.trimEndMs / 1_000) * sampleRate),
    );
    const trimmedPcm = pcm16.subarray(0, keepSamples * 2);
    const wav = encodePcm16Wav(trimmedPcm, sampleRate);
    if (wav.byteLength > MAX_TRIMMED_WAV_BYTES) {
      return { kind: "original", durationMs: analysis.durationMs, fallbackReason: "too_large" };
    }
    return {
      kind: "trimmed",
      buffer: wav,
      mime: "audio/wav",
      fileName: wavFileNameFor(params.fileName, params.filePath),
      durationMs: analysis.durationMs,
      trimmedMs: analysis.trimmedMs,
    };
  }
  return { kind: "original", durationMs: analysis.durationMs };
}

/**
 * Split 16 kHz mono PCM16 dictation audio at every earliest pause >= 500 ms (midpoint in [2.5 s, 20 s])
 * when speech is >= 12 dB above room floor and pause and the rest is silent or spans >= 1 s of speech;
 * past 20 s without a pause, split at the lowest-energy 350 ms window in [12 s, 20 s].
 */
export function splitDictationPcm16(pcm16: Buffer): { parts: Buffer[]; rest: Buffer } {
  const spf = 320;
  const bpf = 640;
  const n = Math.floor(pcm16.byteLength / bpf);
  if (n <= 0) {
    return { parts: [], rest: pcm16 };
  }
  const rms = new Float64Array(n);
  for (let f = 0; f < n; f += 1) {
    let sum = 0;
    for (let i = 0; i < spf; i += 1) {
      sum += (pcm16.readInt16LE(f * bpf + i * 2) / 32_768) ** 2;
    }
    rms[f] = Math.sqrt(sum / spf);
  }
  const restReady = (from: number, thr: number) => {
    const voiced: number[] = [];
    for (let f = from; f < n; f += 1) {
      if ((rms[f] ?? 0) >= thr) {
        voiced.push(f);
      }
    }
    return voiced.length < AUDIO_SILENCE_MIN_VOICED_FRAMES || voiced[voiced.length - 1] - voiced[0] + 1 >= 50;
  };
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < n) {
    const rem = n - offset;
    const slice = rms.subarray(offset);
    const sorted = slice.toSorted();
    const rawFloor = sorted[Math.min(rem - 1, Math.min(Math.floor(rem * 0.1), 10))] ?? 0;
    const speech = sorted[Math.floor(rem * 0.75)] ?? 0;
    const thr = Math.max(
      AUDIO_SILENCE_MIN_SPEECH_RMS,
      Math.min(rawFloor, AUDIO_SILENCE_MAX_NOISE_FLOOR) * AUDIO_SILENCE_NOISE_MULTIPLIER + AUDIO_SILENCE_NOISE_MARGIN,
    );
    let cut = -1;
    if (rawFloor <= AUDIO_SILENCE_MAX_NOISE_FLOOR && speech >= Math.max(rawFloor, 0.0005) * 4) {
      let seen = false;
      let sRun = 0;
      let rStart = -1;
      let rSum = 0;
      const check = (end: number) => {
        const len = end - rStart;
        const mid = Math.round((rStart + end) / 2);
        const ok = len >= 25 && rSum / len <= speech / 4 && mid >= 125 && mid <= 1_000;
        return ok && restReady(offset + mid, thr) ? mid : -1;
      };
      for (let f = 0; f < rem && cut < 0; f += 1) {
        const v = slice[f] ?? 0;
        if (v >= thr) {
          if (rStart >= 0 && seen) {
            cut = check(f);
          }
          rStart = -1;
          rSum = 0;
          if ((sRun += 1) >= AUDIO_SILENCE_MIN_CONSECUTIVE_FRAMES) {
            seen = true;
          }
        } else if (seen) {
          sRun = 0;
          rStart = rStart < 0 ? f : rStart;
          rSum += v;
        } else {
          sRun = 0;
        }
      }
      if (cut < 0 && rStart >= 0 && seen) {
        cut = check(rem);
      }
    }
    if (cut < 0 && rem >= 1_000) {
      const end = Math.min(rem, 1_000);
      let best = Math.min(Math.max(0, end - 18), 600);
      let bestE = Infinity;
      for (let f = best; f + 18 <= end; f += 1) {
        const e = slice.subarray(f, f + 18).reduce((s, v) => s + v * v, 0);
        if (e < bestE) {
          bestE = e;
          best = f;
        }
      }
      cut = best + 9;
    }
    if (cut <= 0) {
      break;
    }
    parts.push(pcm16.subarray(offset * bpf, (offset + cut) * bpf));
    offset += cut;
  }
  return { parts, rest: pcm16.subarray(offset * bpf) };
}

import { runFfmpeg, runFfprobe, type MediaExecOptions } from "../media/ffmpeg-exec.js";
import { textFromUnknown } from "../shared/unknown-text.js";

export const LONG_AUDIO_SEGMENT_MS = 10 * 60_000;
export const LONG_AUDIO_OVERLAP_MS = 5_000;
export const LONG_AUDIO_FFMPEG_TIMEOUT_MS = 10 * 60_000;
export const LONG_AUDIO_FFPROBE_TIMEOUT_MS = 30_000;
/** Measuring a stream with no declared duration: a packet copy, no decode. */
export const LONG_AUDIO_MEASURE_TIMEOUT_MS = 60_000;
/** How far past the caller's limit a measurement reads, so "longer" stays visible. */
export const LONG_AUDIO_MEASURE_CAP_MARGIN_MS = 1_000;

export type LongAudioSegment = {
  index: number;
  startMs: number;
  endMs: number;
  durationMs: number;
};

export type AudioSourceProbe = {
  durationMs: number;
};

type FfprobeAudioJson = {
  streams?: Array<{
    codec_type?: unknown;
    duration?: unknown;
  }>;
  format?: {
    duration?: unknown;
  };
};

type MediaCommandRunner = (args: string[], options?: MediaExecOptions) => Promise<string>;

function parsePositiveSeconds(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number.parseFloat(textFromUnknown(value ?? ""));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * The audio stream's duration as the container states it, or `undefined` when
 * it states none. A browser MediaRecorder WebM (Chrome, Brave, Edge) is written
 * as a live stream and never gets a duration, so a missing one is normal there
 * and is measured instead (`measureAudioDurationMs`).
 */
export function parseAudioSourceDeclaredDuration(stdout: string): number | undefined {
  let parsed: FfprobeAudioJson;
  try {
    parsed = JSON.parse(stdout) as FfprobeAudioJson;
  } catch {
    throw new Error("Audio source metadata is not valid ffprobe JSON");
  }
  const audioStream = parsed.streams?.find((stream) => stream.codec_type === "audio");
  if (!audioStream) {
    throw new Error("Media source has no audio stream");
  }
  const durationSeconds = parsePositiveSeconds(parsed.format?.duration) ?? parsePositiveSeconds(audioStream.duration);
  return durationSeconds ? Math.ceil(durationSeconds * 1_000) : undefined;
}

export function parseAudioSourceProbe(stdout: string): AudioSourceProbe {
  const durationMs = parseAudioSourceDeclaredDuration(stdout);
  if (!durationMs) {
    throw new Error("Audio source has no finite positive duration");
  }
  return { durationMs };
}

/**
 * The furthest output time in FFmpeg `-progress` text. Each block reports
 * `out_time_us` (and `out_time_ms`, which despite its name is also in
 * microseconds); the last block is the end of the stream. `N/A` and negative
 * values are ignored.
 */
export function parseFfmpegProgressDurationMs(stdout: string): number | undefined {
  let maxMicros = 0;
  for (const match of stdout.matchAll(/^out_time_(?:us|ms)=(-?\d+)\s*$/gm)) {
    const micros = Number(match[1]);
    if (Number.isSafeInteger(micros) && micros > maxMicros) {
      maxMicros = micros;
    }
  }
  return maxMicros > 0 ? Math.ceil(maxMicros / 1_000) : undefined;
}

/**
 * Measure a stream that declares no duration by copying its packets to the null
 * muxer: no decode, so memory stays flat and a voice note takes milliseconds.
 * `capMs` stops the copy just past that length, so an endless or very long
 * stream costs at most that much reading, and a result above the caller's limit
 * still refuses it; the timeout bounds the rest.
 */
export async function measureAudioDurationMs(params: {
  filePath: string;
  capMs?: number;
  signal?: AbortSignal;
  runFfmpegCommand?: MediaCommandRunner;
}): Promise<number> {
  const stdout = await (params.runFfmpegCommand ?? runFfmpeg)(
    [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      params.filePath,
      "-map",
      "0:a:0",
      "-vn",
      "-c",
      "copy",
      ...(params.capMs !== undefined ? ["-t", formatFfmpegSeconds(params.capMs)] : []),
      "-f",
      "null",
      "-progress",
      "pipe:1",
      "-nostats",
      "-",
    ],
    {
      timeoutMs: LONG_AUDIO_MEASURE_TIMEOUT_MS,
      signal: params.signal,
    },
  );
  const durationMs = parseFfmpegProgressDurationMs(stdout);
  if (!durationMs) {
    throw new Error("Audio source has no finite positive duration");
  }
  return durationMs;
}

/**
 * The audio's duration: as declared by the container, or measured when it
 * declares none. `maxDurationMs` is the caller's limit: a measurement stops one
 * second past it, so anything longer still comes back over the limit.
 */
export async function probeAudioSource(params: {
  filePath: string;
  signal?: AbortSignal;
  maxDurationMs?: number;
  runProbe?: MediaCommandRunner;
  runFfmpegCommand?: MediaCommandRunner;
}): Promise<AudioSourceProbe> {
  const stdout = await (params.runProbe ?? runFfprobe)(
    [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "stream=codec_type,duration:format=duration",
      "-of",
      "json",
      params.filePath,
    ],
    {
      timeoutMs: LONG_AUDIO_FFPROBE_TIMEOUT_MS,
      signal: params.signal,
    },
  );
  const declaredMs = parseAudioSourceDeclaredDuration(stdout);
  if (declaredMs) {
    return { durationMs: declaredMs };
  }
  const durationMs = await measureAudioDurationMs({
    filePath: params.filePath,
    ...(params.maxDurationMs !== undefined ? { capMs: params.maxDurationMs + LONG_AUDIO_MEASURE_CAP_MARGIN_MS } : {}),
    signal: params.signal,
    runFfmpegCommand: params.runFfmpegCommand,
  });
  return { durationMs };
}

export function planLongAudioSegments(
  durationMs: number,
  options: {
    segmentMs?: number;
    overlapMs?: number;
  } = {},
): LongAudioSegment[] {
  const segmentMs = options.segmentMs ?? LONG_AUDIO_SEGMENT_MS;
  const overlapMs = options.overlapMs ?? LONG_AUDIO_OVERLAP_MS;
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new Error("Audio duration must be a finite positive number");
  }
  if (
    !Number.isSafeInteger(segmentMs) ||
    !Number.isSafeInteger(overlapMs) ||
    segmentMs <= 0 ||
    overlapMs < 0 ||
    overlapMs >= segmentMs
  ) {
    throw new Error("Invalid long-audio segment or overlap boundary");
  }

  const endBoundaryMs = Math.ceil(durationMs);
  const strideMs = segmentMs - overlapMs;
  const segments: LongAudioSegment[] = [];
  for (let startMs = 0; startMs < endBoundaryMs; startMs += strideMs) {
    const endMs = Math.min(startMs + segmentMs, endBoundaryMs);
    segments.push({
      index: segments.length,
      startMs,
      endMs,
      durationMs: endMs - startMs,
    });
    if (endMs >= endBoundaryMs) {
      break;
    }
  }
  return segments;
}

function normalizeTranscriptWord(word: string): string {
  return word
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

function mergeTranscriptPair(left: string, right: string, maxOverlapWords: number): string {
  const leftTrimmed = left.trim();
  const rightTrimmed = right.trim();
  if (!leftTrimmed) {
    return rightTrimmed;
  }
  if (!rightTrimmed) {
    return leftTrimmed;
  }

  const leftWords = leftTrimmed.split(/\s+/);
  const rightWords = rightTrimmed.split(/\s+/);
  const overlapLimit = Math.min(maxOverlapWords, leftWords.length, rightWords.length);
  for (let overlap = overlapLimit; overlap >= 2; overlap -= 1) {
    let matches = true;
    for (let offset = 0; offset < overlap; offset += 1) {
      const leftWord = normalizeTranscriptWord(leftWords[leftWords.length - overlap + offset] ?? "");
      const rightWord = normalizeTranscriptWord(rightWords[offset] ?? "");
      if (!leftWord || leftWord !== rightWord) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const remainder = rightWords.slice(overlap).join(" ");
      return remainder ? `${leftTrimmed} ${remainder}` : leftTrimmed;
    }
  }
  return `${leftTrimmed}\n\n${rightTrimmed}`;
}

export function mergeOverlappingTranscripts(
  transcripts: readonly string[],
  options: { maxOverlapWords?: number } = {},
): string {
  const maxOverlapWords = options.maxOverlapWords ?? 80;
  if (!Number.isSafeInteger(maxOverlapWords) || maxOverlapWords < 0) {
    throw new Error("maxOverlapWords must be a non-negative integer");
  }
  return transcripts.reduce((merged, transcript) => mergeTranscriptPair(merged, transcript, maxOverlapWords), "");
}

function formatFfmpegSeconds(milliseconds: number): string {
  return (milliseconds / 1_000).toFixed(3);
}

export async function createLongAudioSegment(params: {
  sourcePath: string;
  outputPath: string;
  segment: LongAudioSegment;
  signal?: AbortSignal;
  runFfmpegCommand?: MediaCommandRunner;
}): Promise<void> {
  await (params.runFfmpegCommand ?? runFfmpeg)(
    [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      formatFfmpegSeconds(params.segment.startMs),
      "-t",
      formatFfmpegSeconds(params.segment.durationMs),
      "-i",
      params.sourcePath,
      "-map",
      "0:a:0",
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "flac",
      "-compression_level",
      "5",
      "-y",
      params.outputPath,
    ],
    {
      timeoutMs: LONG_AUDIO_FFMPEG_TIMEOUT_MS,
      signal: params.signal,
    },
  );
}

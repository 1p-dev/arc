import { runFfmpeg, runFfprobe, type MediaExecOptions } from "../media/ffmpeg-exec.js";
import { textFromUnknown } from "../shared/unknown-text.js";

export const LONG_AUDIO_SEGMENT_MS = 10 * 60_000;
export const LONG_AUDIO_OVERLAP_MS = 5_000;
export const LONG_AUDIO_FFMPEG_TIMEOUT_MS = 10 * 60_000;
export const LONG_AUDIO_FFPROBE_TIMEOUT_MS = 30_000;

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

export function parseAudioSourceProbe(stdout: string): AudioSourceProbe {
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
  if (!durationSeconds) {
    throw new Error("Audio source has no finite positive duration");
  }
  return { durationMs: Math.ceil(durationSeconds * 1_000) };
}

export async function probeAudioSource(params: {
  filePath: string;
  signal?: AbortSignal;
  runProbe?: MediaCommandRunner;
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
  return parseAudioSourceProbe(stdout);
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

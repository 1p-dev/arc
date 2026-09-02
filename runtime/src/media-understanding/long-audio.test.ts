import { describe, expect, it, vi } from "vitest";
import type { MediaExecOptions } from "../media/ffmpeg-exec.js";
import {
  createLongAudioSegment,
  LONG_AUDIO_FFMPEG_TIMEOUT_MS,
  mergeOverlappingTranscripts,
  parseAudioSourceProbe,
  planLongAudioSegments,
} from "./long-audio.js";

describe("planLongAudioSegments", () => {
  it("plans deterministic overlapping ten-minute segments", () => {
    expect(planLongAudioSegments(1_201_000)).toEqual([
      { index: 0, startMs: 0, endMs: 600_000, durationMs: 600_000 },
      { index: 1, startMs: 595_000, endMs: 1_195_000, durationMs: 600_000 },
      { index: 2, startMs: 1_190_000, endMs: 1_201_000, durationMs: 11_000 },
    ]);
  });
});

describe("mergeOverlappingTranscripts", () => {
  it("removes the longest shared word boundary without losing later text", () => {
    expect(
      mergeOverlappingTranscripts([
        "The first section ends with this shared phrase.",
        "This shared phrase continues into the second section.",
      ]),
    ).toBe("The first section ends with this shared phrase. continues into the second section.");
  });

  it("keeps non-overlapping segments separated", () => {
    expect(mergeOverlappingTranscripts(["first segment", "second segment"])).toBe(
      "first segment\n\nsecond segment",
    );
  });
});

describe("parseAudioSourceProbe", () => {
  it("requires a real audio stream and finite duration", () => {
    expect(
      parseAudioSourceProbe(
        JSON.stringify({ streams: [{ codec_type: "audio" }], format: { duration: "42.125" } }),
      ),
    ).toEqual({ durationMs: 42_125 });
    expect(() =>
      parseAudioSourceProbe(JSON.stringify({ streams: [], format: { duration: "42" } })),
    ).toThrow("no audio stream");
    expect(() => parseAudioSourceProbe("not-json")).toThrow("not valid ffprobe JSON");
  });
});

describe("createLongAudioSegment", () => {
  it("normalizes the first audio stream and passes cancellation to FFmpeg", async () => {
    const signal = new AbortController().signal;
    const runFfmpegCommand = vi.fn(
      async (_args: string[], _options?: MediaExecOptions): Promise<string> => "",
    );
    await createLongAudioSegment({
      sourcePath: "/workspace/source.m4a",
      outputPath: "/scratch/segment.flac",
      segment: { index: 1, startMs: 595_000, endMs: 1_195_000, durationMs: 600_000 },
      signal,
      runFfmpegCommand,
    });

    expect(runFfmpegCommand).toHaveBeenCalledOnce();
    const [args, options] = runFfmpegCommand.mock.calls[0] ?? [];
    expect(args).toEqual(
      expect.arrayContaining(["-ss", "595.000", "-t", "600.000", "-ac", "1", "-ar", "16000"]),
    );
    expect(options).toEqual({ timeoutMs: LONG_AUDIO_FFMPEG_TIMEOUT_MS, signal });
  });
});

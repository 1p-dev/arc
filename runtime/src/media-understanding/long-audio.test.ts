import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { MediaExecOptions } from "../media/ffmpeg-exec.js";
import {
  createLongAudioSegment,
  LONG_AUDIO_FFMPEG_TIMEOUT_MS,
  LONG_AUDIO_MEASURE_TIMEOUT_MS,
  mergeOverlappingTranscripts,
  parseAudioSourceProbe,
  parseFfmpegProgressDurationMs,
  planLongAudioSegments,
  probeAudioSource,
} from "./long-audio.js";

// Captured verbatim from a real Brave voice note (MediaRecorder,
// audio/webm;codecs=opus, 51,770 B) with the ffprobe and FFmpeg 6.1 the
// gateway runs. The recording itself stays private; these outputs are its shape.
const BRAVE_VOICE_NOTE_FFPROBE_JSON = `{
    "programs": [

    ],
    "streams": [
        {
            "codec_type": "audio"
        }
    ],
    "format": {

    }
}
`;
const BRAVE_VOICE_NOTE_FFMPEG_PROGRESS = `bitrate=N/A
total_size=0
out_time_us=0
out_time_ms=0
out_time=00:00:00.000000
dup_frames=0
drop_frames=0
speed=N/A
progress=continue
bitrate=N/A
total_size=N/A
out_time_us=4565000
out_time_ms=4565000
out_time=00:00:04.565000
dup_frames=0
drop_frames=0
speed=8.81e+03x
progress=end
`;
// What the same copy prints when it reads no packet at all.
const NO_PACKET_FFMPEG_PROGRESS = `bitrate=N/A
total_size=N/A
out_time_us=N/A
out_time_ms=N/A
out_time=N/A
dup_frames=0
drop_frames=0
speed=N/A
progress=end
`;

const CHROMIUM_FIXTURE = fileURLToPath(new URL("./test-fixtures/chromium-recording-no-duration.webm", import.meta.url));
const hasFfmpeg =
  spawnSync("ffprobe", ["-version"], { stdio: "ignore" }).status === 0 &&
  spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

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
    expect(mergeOverlappingTranscripts(["first segment", "second segment"])).toBe("first segment\n\nsecond segment");
  });
});

describe("parseAudioSourceProbe", () => {
  it("requires a real audio stream and finite duration", () => {
    expect(
      parseAudioSourceProbe(JSON.stringify({ streams: [{ codec_type: "audio" }], format: { duration: "42.125" } })),
    ).toEqual({ durationMs: 42_125 });
    expect(() => parseAudioSourceProbe(JSON.stringify({ streams: [], format: { duration: "42" } }))).toThrow(
      "no audio stream",
    );
    expect(() => parseAudioSourceProbe("not-json")).toThrow("not valid ffprobe JSON");
  });

  it("still refuses a browser recording's duration-less metadata on its own", () => {
    expect(() => parseAudioSourceProbe(BRAVE_VOICE_NOTE_FFPROBE_JSON)).toThrow("no finite positive duration");
  });
});

describe("parseFfmpegProgressDurationMs", () => {
  it("reads the end of a real browser recording from FFmpeg's progress", () => {
    expect(parseFfmpegProgressDurationMs(BRAVE_VOICE_NOTE_FFMPEG_PROGRESS)).toBe(4_565);
  });

  it("finds nothing when no packet was read", () => {
    expect(parseFfmpegProgressDurationMs(NO_PACKET_FFMPEG_PROGRESS)).toBeUndefined();
    expect(parseFfmpegProgressDurationMs("")).toBeUndefined();
    expect(parseFfmpegProgressDurationMs("out_time_us=-23000\nprogress=end\n")).toBeUndefined();
  });
});

describe("probeAudioSource", () => {
  function runners(progress: string | Error, probeJson = BRAVE_VOICE_NOTE_FFPROBE_JSON) {
    const runProbe = vi.fn(async (_args: string[], _options?: MediaExecOptions) => probeJson);
    const runFfmpegCommand = vi.fn(async (_args: string[], _options?: MediaExecOptions) => {
      if (progress instanceof Error) {
        throw progress;
      }
      return progress;
    });
    return { runProbe, runFfmpegCommand };
  }

  it("uses a declared duration without measuring", async () => {
    const { runProbe, runFfmpegCommand } = runners(
      BRAVE_VOICE_NOTE_FFMPEG_PROGRESS,
      JSON.stringify({ streams: [{ codec_type: "audio" }], format: { duration: "42.125" } }),
    );
    await expect(probeAudioSource({ filePath: "/w/a.m4a", runProbe, runFfmpegCommand })).resolves.toEqual({
      durationMs: 42_125,
    });
    expect(runFfmpegCommand).not.toHaveBeenCalled();
  });

  it("measures a browser recording that declares no duration, capped just past the limit", async () => {
    const signal = new AbortController().signal;
    const { runProbe, runFfmpegCommand } = runners(BRAVE_VOICE_NOTE_FFMPEG_PROGRESS);
    await expect(
      probeAudioSource({ filePath: "/w/voice.webm", maxDurationMs: 60_000, signal, runProbe, runFfmpegCommand }),
    ).resolves.toEqual({ durationMs: 4_565 });

    expect(runFfmpegCommand).toHaveBeenCalledOnce();
    const [args, options] = runFfmpegCommand.mock.calls[0] ?? [];
    expect(args).toEqual(expect.arrayContaining(["-c", "copy", "-f", "null", "-progress", "pipe:1"]));
    expect(args?.slice(args.indexOf("-t"), args.indexOf("-t") + 2)).toEqual(["-t", "61.000"]);
    expect(options).toEqual({ timeoutMs: LONG_AUDIO_MEASURE_TIMEOUT_MS, signal });
  });

  it("reports a stream that reaches the cap as over the limit", async () => {
    const { runProbe, runFfmpegCommand } = runners(
      "out_time_us=0\nprogress=continue\nout_time_us=61525000\nprogress=end\n",
    );
    const probe = await probeAudioSource({
      filePath: "/w/long.webm",
      maxDurationMs: 60_000,
      runProbe,
      runFfmpegCommand,
    });
    expect(probe.durationMs).toBeGreaterThan(60_000);
  });

  it("refuses a stream with no packets, a failed copy and a timed-out copy", async () => {
    for (const outcome of [
      NO_PACKET_FFMPEG_PROGRESS,
      new Error("Invalid data found when processing input"),
      Object.assign(new Error("Command failed: ffmpeg"), { killed: true, signal: "SIGTERM" }),
    ]) {
      const { runProbe, runFfmpegCommand } = runners(outcome);
      await expect(probeAudioSource({ filePath: "/w/bad.webm", runProbe, runFfmpegCommand })).rejects.toThrow();
    }
  });

  it("does not measure a file with no audio stream", async () => {
    const { runProbe, runFfmpegCommand } = runners(BRAVE_VOICE_NOTE_FFMPEG_PROGRESS, JSON.stringify({ streams: [] }));
    await expect(probeAudioSource({ filePath: "/w/a.webm", runProbe, runFfmpegCommand })).rejects.toThrow(
      "no audio stream",
    );
    expect(runFfmpegCommand).not.toHaveBeenCalled();
  });
});

// Real FFmpeg on a real Chromium MediaRecorder file. The gate's runners have no
// FFmpeg, so this runs where it is installed (the gateway image, mai).
describe.skipIf(!hasFfmpeg)("probeAudioSource with FFmpeg on a real Chromium recording", () => {
  it("measures the duration the container leaves out", async () => {
    const probe = await probeAudioSource({ filePath: CHROMIUM_FIXTURE, maxDurationMs: 12 * 60 * 60_000 });
    expect(probe.durationMs).toBeGreaterThan(1_500);
    expect(probe.durationMs).toBeLessThan(2_500);
  });

  it("stops at the cap and reports the recording as over a shorter limit", async () => {
    const probe = await probeAudioSource({ filePath: CHROMIUM_FIXTURE, maxDurationMs: 500 });
    expect(probe.durationMs).toBeGreaterThan(500);
  });

  it("refuses a file that is not audio", async () => {
    await expect(probeAudioSource({ filePath: fileURLToPath(import.meta.url) })).rejects.toThrow();
  });
});

describe("createLongAudioSegment", () => {
  it("normalizes the first audio stream and passes cancellation to FFmpeg", async () => {
    const signal = new AbortController().signal;
    const runFfmpegCommand = vi.fn(async (_args: string[], _options?: MediaExecOptions): Promise<string> => "");
    await createLongAudioSegment({
      sourcePath: "/workspace/source.m4a",
      outputPath: "/scratch/segment.flac",
      segment: { index: 1, startMs: 595_000, endMs: 1_195_000, durationMs: 600_000 },
      signal,
      runFfmpegCommand,
    });

    expect(runFfmpegCommand).toHaveBeenCalledOnce();
    const [args, options] = runFfmpegCommand.mock.calls[0] ?? [];
    expect(args).toEqual(expect.arrayContaining(["-ss", "595.000", "-t", "600.000", "-ac", "1", "-ar", "16000"]));
    expect(options).toEqual({ timeoutMs: LONG_AUDIO_FFMPEG_TIMEOUT_MS, signal });
  });
});

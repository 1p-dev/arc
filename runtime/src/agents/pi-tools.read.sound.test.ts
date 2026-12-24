import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHostWorkspaceReadTool, createSandboxedReadTool } from "./pi-tools.read.js";
import {
  MAX_SOUND_BYTES,
  MAX_SOUND_SECONDS,
  playedSoundOf,
  READ_TOOL_SOUND_DESCRIPTION,
  resolveSoundReach,
  SOUND_NOT_ATTACHED_LINE,
  type SoundReach,
} from "./played-sound.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";

const probe = vi.hoisted(() => ({
  durationMs: 2_000 as number | Error,
  videoStreams: "",
}));

vi.mock("../media-understanding/long-audio.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media-understanding/long-audio.js")>()),
  probeAudioSource: vi.fn(async () => {
    if (probe.durationMs instanceof Error) {
      throw probe.durationMs;
    }
    return { durationMs: probe.durationMs };
  }),
}));

vi.mock("../media/ffmpeg-exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media/ffmpeg-exec.js")>()),
  runFfprobe: vi.fn(async () => probe.videoStreams),
}));

function wav(dataBytes = 64): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8_000, 24);
  header.writeUInt32LE(8_000, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, Buffer.alloc(dataBytes, 0x80)]);
}

const WEBM = Buffer.concat([
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84]),
  Buffer.from("webm"),
  Buffer.alloc(64),
]);
const FLAC = Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(64)]);
const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypisom"),
  Buffer.from([0, 0, 2, 0]),
  Buffer.from("isomiso2"),
  Buffer.alloc(64),
]);

let root: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-read-sound-")));
  probe.durationMs = 2_000;
  probe.videoStreams = "";
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function read(name: string, bytes: Buffer, soundReach: SoundReach = "played") {
  await fs.writeFile(path.join(root, name), bytes);
  const tool = createHostWorkspaceReadTool(root, { soundReach });
  const result = await tool.execute("call-1", { path: name }, undefined);
  expect(result.content).toHaveLength(1);
  const block = result.content[0] as { type: string; text: string };
  expect(block.type).toBe("text");
  return { text: block.text, played: playedSoundOf(block)?.sound };
}

describe("the read tool on a sound file", () => {
  it("answers a model that hears with the file's name and a reference, never the sound itself", async () => {
    const bytes = wav();
    const { text, played } = await read("clip.wav", bytes);
    expect(text).toBe(`Audio file [audio/wav]: clip.wav (2 s, 0.1 MB)\n${SOUND_NOT_ATTACHED_LINE}`);
    expect(played).toMatchObject({
      path: path.join(root, "clip.wav"),
      bytes: bytes.length,
      mimeType: "audio/wav",
      seconds: 2,
    });
  });

  it("says it was not heard, why, and what to do, for a connection and for a model", async () => {
    const connection = await read("clip.wav", wav(), "connection");
    expect(connection.text).toContain("You have not heard this file. This model can hear, but the account");
    expect(connection.text).toContain("such as a router account");
    expect(connection.text).toContain("the chat needs a direct ChatGPT sign-in");
    expect(connection.played).toBeUndefined();
    const model = await read("clip.wav", wav(), "model");
    expect(model.text).toContain("You have not heard this file, because this model can't hear audio.");
    expect(model.text).toContain("the chat needs a model that can: GPT-6.3 Astra on a direct ChatGPT sign-in");
    expect(model.played).toBeUndefined();
  });

  it("knows an m4a and a sound-only webm by their content, and leaves other video alone", async () => {
    expect((await read("clip.m4a", MP4)).played?.mimeType).toBe("audio/mp4");
    expect((await read("clip.webm", WEBM)).played?.mimeType).toBe("audio/webm");
    probe.videoStreams = "video\n";
    const video = await read("film.webm", WEBM);
    expect(video.text).toContain("it is a video");
    expect(video.played).toBeUndefined();
    expect((await read("film.mp4", MP4)).text).not.toContain("Audio file");
  });

  it("leaves text readable that only looks like sound, by its first bytes or by its name", async () => {
    const pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:00\nsize 12\n";
    // A UTF-16 file opens with FF FE, which reads as a bare MPEG frame.
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello from a shell\r\n", "utf16le")]);
    for (const reach of ["played", "connection", "model"] as const) {
      expect((await read("clip.wav", Buffer.from(pointer), reach)).text).toBe(pointer);
      for (const text of [
        "MAC Address,IP,Host\n00:00:00:00:00:00,192.0.2.1,printer\n",
        "ID3 tags are stored at the start of the file.\n",
        "FORM 10-K annual report\n",
        "DSD is a format for sound.\n",
      ]) {
        expect((await read("notes.csv", Buffer.from(text), reach)).text).toBe(text);
      }
      expect((await read("out.txt", utf16, reach)).text).toBe(utf16.toString("utf8"));
      expect((await read("out.mp3", utf16, reach)).text).toBe(utf16.toString("utf8"));
    }
    const frame = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(64)]);
    expect((await read("clip.mp3", frame)).played?.mimeType).toBe("audio/mpeg");
    expect((await read("data.bin", frame)).text).not.toContain("Audio file");
    const tagged = Buffer.concat([Buffer.from("ID3\x04\0\0\0\0\0\0", "latin1"), frame]);
    expect((await read("tagged", tagged)).played?.mimeType).toBe("audio/mpeg");
  });

  it("does not play what it can't: too long, too large, another format, or no measured length", async () => {
    probe.durationMs = 300_900;
    expect((await read("five.wav", wav())).played?.seconds).toBe(300.9);
    probe.durationMs = 301_100;
    const long = await read("long.wav", wav());
    expect(long.text).toContain("you have not heard it: it is longer than 5 minutes");
    expect(long.played).toBeUndefined();

    probe.durationMs = 2_000;
    const large = await read("large.wav", wav(MAX_SOUND_BYTES));
    expect(large.text).toContain("the limit is 32.0 MB");
    expect(large.played).toBeUndefined();

    const flac = await read("clip.flac", FLAC);
    expect(flac.text).toContain("this format can't be played");
    expect(flac.played).toBeUndefined();

    probe.durationMs = new Error("Media source has no audio stream");
    const damaged = await read("bad.wav", wav());
    expect(damaged.text).toContain("you have not heard it: its length can't be measured");
    expect(damaged.played).toBeUndefined();
  });

  it("reads text the same for both, and names sound in the description only for a model that hears", async () => {
    await fs.writeFile(path.join(root, "notes.txt"), "one\ntwo\n");
    const deaf = createHostWorkspaceReadTool(root);
    const hearing = createHostWorkspaceReadTool(root, { soundReach: "played" });
    expect(await hearing.execute("c", { path: "notes.txt" }, undefined)).toEqual(
      await deaf.execute("c", { path: "notes.txt" }, undefined),
    );
    expect(deaf.description).not.toContain("Audio");
    for (const soundReach of ["connection", "model"] as const) {
      expect(createHostWorkspaceReadTool(root, { soundReach }).description).toBe(deaf.description);
    }
    expect(hearing.description).toBe(`${deaf.description} ${READ_TOOL_SOUND_DESCRIPTION}`);
    expect(READ_TOOL_SOUND_DESCRIPTION).toBe(
      "Audio files (wav, mp3, m4a, webm, ogg) are played to you, up to 5 minutes and 32 MB at a time.",
    );
    expect([MAX_SOUND_SECONDS / 60, MAX_SOUND_BYTES / 1024 / 1024]).toEqual([5, 32]);
  });

  it("reads through a sandbox, and says so when the sandbox gives no host path", async () => {
    const bytes = wav();
    await fs.writeFile(path.join(root, "clip.wav"), bytes);
    const bridge = (hostPath: string | undefined) =>
      ({
        resolvePath: () => ({ hostPath, relativePath: "clip.wav", containerPath: "/workspace/clip.wav" }),
        readFile: async () => bytes,
        stat: async () => ({ type: "file", size: bytes.length, mtimeMs: 0 }),
      }) as unknown as SandboxFsBridge;
    const run = async (hostPath: string | undefined) => {
      const tool = createSandboxedReadTool({ root, bridge: bridge(hostPath), soundReach: "played" });
      return (await tool.execute("c", { path: "clip.wav" }, undefined)).content[0];
    };
    expect(playedSoundOf(await run(path.join(root, "clip.wav")))?.sound.bytes).toBe(bytes.length);
    expect(((await run(path.join(root, "gone.wav"))) as { text: string }).text).toContain("the file changed or went");
    const without = await run(undefined);
    expect(playedSoundOf(without)).toBeUndefined();
    expect((without as { text: string }).text).toContain("you have not heard it");
  });
});

it("refuses a file too large in a sandbox before loading it", async () => {
  const readFile = vi.fn(async () => wav());
  const bridge = {
    resolvePath: () => ({
      hostPath: path.join(root, "clip.wav"),
      relativePath: "clip.wav",
      containerPath: "/w/clip.wav",
    }),
    readFile,
    readFileRange: async () => wav(),
    stat: async () => ({ type: "file", size: MAX_SOUND_BYTES + 1, mtimeMs: 0 }),
  } as unknown as SandboxFsBridge;
  const tool = createSandboxedReadTool({ root, bridge, soundReach: "played" });
  const result = await tool.execute("c", { path: "clip.wav" }, undefined);
  expect((result.content[0] as { text: string }).text).toContain("the limit is 32.0 MB");
  expect(readFile).not.toHaveBeenCalled();
});

describe("resolveSoundReach", () => {
  const signIn = {
    id: "gpt-6.3-astra",
    provider: "openai-codex",
    api: "openai-codex-responses",
    baseUrl: "https://chatgpt.com/backend-api",
  };
  const apiKey = {
    id: "gpt-6.3-astra",
    provider: "openai",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
  };

  it("plays only to Astra on a direct OpenAI sign-in or key", () => {
    expect(resolveSoundReach(signIn, "openai-codex:default")).toBe("played");
    expect(resolveSoundReach(apiKey, undefined)).toBe("played");
    expect(resolveSoundReach(signIn, "openai-codex:via:cliproxy:a1")).toBe("connection");
    expect(resolveSoundReach({ ...apiKey, provider: "openrouter", id: "openai/gpt-6.3-astra" }, undefined)).toBe(
      "connection",
    );
    for (const baseUrl of [
      undefined,
      "http://127.0.0.1:8317/v1",
      "http://api.openai.com/v1",
      "https://api.openai.com.example.com/v1",
    ]) {
      expect(resolveSoundReach({ ...apiKey, baseUrl }, undefined)).toBe("connection");
    }
    expect(resolveSoundReach({ ...signIn, id: "gpt-6.2-astra" }, undefined)).toBe("model");
    expect(resolveSoundReach({ ...signIn, id: "claude-opus-4-6" }, "openai-codex:via:cliproxy:a1")).toBe("model");
  });
});

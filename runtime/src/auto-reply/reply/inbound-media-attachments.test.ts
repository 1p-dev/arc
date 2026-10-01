import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EasyConfig } from "../../config/config.js";
import type { GeneratedMediaDestination } from "../../sessions/generated-media-destination.js";
import { importInboundMediaAttachments } from "./inbound-media-attachments.js";

const UUID = "6f1c2d3e-0000-4000-8000-000000000001";

describe("importInboundMediaAttachments", () => {
  let root: string;
  let stateDir: string;
  let inboundDir: string;
  let workspaceDir: string;
  let destination: GeneratedMediaDestination;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "inbound-media-")));
    stateDir = path.join(root, "state");
    inboundDir = path.join(stateDir, "media", "inbound");
    workspaceDir = path.join(root, "workspace");
    await fs.mkdir(inboundDir, { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });
    vi.stubEnv("EASY_STATE_DIR", stateDir);
    destination = {
      workspaceDir,
      workspaceId: "ws-main",
      dir: path.join(workspaceDir, "media", "inbound"),
      relativeDir: "media/inbound",
    };
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  const run = (ctx: Record<string, unknown>, resolved: GeneratedMediaDestination | null = destination) =>
    importInboundMediaAttachments({
      ctx,
      cfg: {} as EasyConfig,
      agentId: "main",
      sessionKey: "agent:main:telegram:direct:1",
      workspaceDir,
      resolveDestination: () => resolved,
    });

  async function inboundFile(name: string, bytes = "jpeg-bytes"): Promise<string> {
    const file = path.join(inboundDir, name);
    await fs.writeFile(file, bytes);
    return file;
  }

  it("puts a channel photo in the chat's workspace and names it as a manifest entry", async () => {
    const photo = await inboundFile(`file_133---${UUID}.jpg`);

    const refs = await run({ MediaPath: photo, MediaType: "image/jpeg" });

    expect(refs).toEqual([
      {
        workspaceId: "ws-main",
        path: `media/inbound/file_133---${UUID}.jpg`,
        fileName: "file_133.jpg",
        mimeType: "image/jpeg",
        size: "jpeg-bytes".length,
      },
    ]);
    await expect(fs.readFile(path.join(workspaceDir, refs[0].path), "utf8")).resolves.toBe("jpeg-bytes");
  });

  it("keeps an album's files in the order the channel gave them", async () => {
    const first = await inboundFile(`a---${UUID}.jpg`);
    const second = await inboundFile(`b---${UUID}.png`);

    const refs = await run({ MediaPaths: [first, second], MediaTypes: ["image/jpeg", "image/png"] });

    expect(refs.map((ref) => [ref.path, ref.mimeType])).toEqual([
      [`media/inbound/a---${UUID}.jpg`, "image/jpeg"],
      [`media/inbound/b---${UUID}.png`, "image/png"],
    ]);
  });

  it("copies a file once, however often the turn is retried", async () => {
    const photo = await inboundFile(`file_1---${UUID}.jpg`);
    await run({ MediaPath: photo });
    await fs.writeFile(photo, "changed-after-the-first-copy");

    const refs = await run({ MediaPath: photo });

    expect(refs[0]?.size).toBe("jpeg-bytes".length);
  });

  it("leaves out a file the model already reads as words, as the note does", async () => {
    // A transcribed voice note reaches the model as its transcript; a manifest
    // entry would hand it the recording as well.
    const voice = await inboundFile(`voice---${UUID}.ogg`, "ogg-bytes");
    const photo = await inboundFile(`file_2---${UUID}.jpg`);

    const refs = await run({
      MediaPaths: [voice, photo],
      MediaTypes: ["audio/ogg", "image/jpeg"],
      MediaUnderstanding: [{ kind: "audio.transcription", attachmentIndex: 0, text: "hello", provider: "groq" }],
    });

    expect(refs.map((ref) => ref.fileName)).toEqual(["file_2.jpg"]);
  });

  it("leaves the message without a manifest when the chat has no registered workspace", async () => {
    const photo = await inboundFile(`file_1---${UUID}.jpg`);
    await expect(run({ MediaPath: photo }, null)).resolves.toEqual([]);
  });

  it("never copies a path from outside the media store", async () => {
    const credentialsFile = path.join(stateDir, "credentials.json");
    await fs.writeFile(credentialsFile, "{}");
    const elsewhere = path.join(root, "elsewhere.jpg");
    await fs.writeFile(elsewhere, "x");

    const refs = await run({
      MediaPaths: [
        credentialsFile,
        elsewhere,
        // `..` out of the inbound folder, and a relative path.
        path.join(inboundDir, "..", "..", "credentials.json"),
        "media/inbound/relative.jpg",
      ],
    });

    expect(refs).toEqual([]);
    await expect(fs.readdir(workspaceDir)).resolves.toEqual([]);
  });

  it("never follows a link in the media store to a file outside it", async () => {
    const outside = path.join(root, "outside.txt");
    await fs.writeFile(outside, "outside");
    const link = path.join(inboundDir, `file_9---${UUID}.jpg`);
    await fs.symlink(outside, link);

    await expect(run({ MediaPath: link })).resolves.toEqual([]);
    await expect(fs.readdir(workspaceDir)).resolves.toEqual([]);
  });

  it("leaves a remote attachment to its own staging", async () => {
    const photo = await inboundFile(`file_1---${UUID}.jpg`);
    await expect(run({ MediaPath: photo, MediaRemoteHost: "mac.local" })).resolves.toEqual([]);
  });
});

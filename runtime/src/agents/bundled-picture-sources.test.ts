import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentPictureDigest } from "../flowdown/runtime/agent-card-names.js";
import { readBundledPictureSources, readShippedPictureFile } from "./bundled-picture-sources.js";

/**
 * The shipped pictures a card's digest is matched against. A file is read
 * through ONE handle opened without following links, and checked on that handle,
 * so what was checked is what is read (security review of 94f637b130, L3): a link
 * swapped in after the folder was listed, a named pipe, a directory or a file
 * past any sensible size is no source, and none of them can hold the boot.
 */

let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipped-pictures-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("reading one shipped picture file", () => {
  it("gives a plain file's bytes", async () => {
    const file = path.join(dir, "face.webp");
    fs.writeFileSync(file, "a picture");

    expect(await readShippedPictureFile(file)).toEqual(Buffer.from("a picture"));
  });

  it("gives nothing for a file that is not there", async () => {
    expect(await readShippedPictureFile(path.join(dir, "gone.webp"))).toBeNull();
  });

  it("refuses a link, though it points at a plain file", async () => {
    const real = path.join(dir, "real.webp");
    fs.writeFileSync(real, "a picture");
    fs.symlinkSync(real, path.join(dir, "link.webp"));

    expect(await readShippedPictureFile(path.join(dir, "link.webp"))).toBeNull();
  });

  it("refuses a named pipe at once, without waiting for a writer", async () => {
    const pipe = path.join(dir, "pipe.webp");
    execFileSync("mkfifo", [pipe]);
    const started = Date.now();

    expect(await readShippedPictureFile(pipe)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("refuses a directory, and a file past any sensible size", async () => {
    fs.mkdirSync(path.join(dir, "folder.webp"));
    const huge = path.join(dir, "huge.webp");
    fs.writeFileSync(huge, "");
    fs.truncateSync(huge, 9 * 1024 * 1024);

    expect(await readShippedPictureFile(path.join(dir, "folder.webp"))).toBeNull();
    expect(await readShippedPictureFile(huge)).toBeNull();
  });
});

describe("finding the shipped files that cards name", () => {
  const where = () => ({
    assetsDir: path.join(dir, "avatars"),
    poolDir: path.join(dir, "avatars", "pool"),
    templatesDir: path.join(dir, "templates"),
  });

  it("returns the bytes behind each wanted digest, from every shipped place, and nothing for the rest", async () => {
    fs.mkdirSync(path.join(dir, "avatars", "pool"), { recursive: true });
    fs.mkdirSync(path.join(dir, "templates", "packs", "pack-a"), { recursive: true });
    fs.writeFileSync(path.join(dir, "avatars", "coder.webp"), "asset");
    fs.writeFileSync(path.join(dir, "avatars", "pool", "face.webp"), "pool");
    fs.writeFileSync(path.join(dir, "templates", "packs", "pack-a", "avatar.png"), "pack");

    const found = await readBundledPictureSources(
      new Set(["asset", "pool", "pack", "unknown"].map((text) => agentPictureDigest(Buffer.from(text)))),
      where(),
    );

    expect([...found.values()].map((bytes) => bytes.toString()).toSorted()).toEqual(["asset", "pack", "pool"]);
  });

  it("reads nothing at all when nothing is wanted", async () => {
    fs.mkdirSync(path.join(dir, "avatars"), { recursive: true });
    fs.writeFileSync(path.join(dir, "avatars", "coder.webp"), "asset");

    expect((await readBundledPictureSources(new Set(), where())).size).toBe(0);
  });

  it("skips a link in a shipped folder and a link that is a whole pack folder", async () => {
    fs.mkdirSync(path.join(dir, "avatars"), { recursive: true });
    fs.mkdirSync(path.join(dir, "templates", "packs"), { recursive: true });
    fs.mkdirSync(path.join(dir, "elsewhere", "pack-b"), { recursive: true });
    fs.writeFileSync(path.join(dir, "elsewhere", "real.webp"), "linked");
    fs.writeFileSync(path.join(dir, "elsewhere", "pack-b", "avatar.png"), "linked pack");
    fs.symlinkSync(path.join(dir, "elsewhere", "real.webp"), path.join(dir, "avatars", "coder.webp"));
    fs.symlinkSync(path.join(dir, "elsewhere", "pack-b"), path.join(dir, "templates", "packs", "pack-b"));

    const found = await readBundledPictureSources(
      new Set(["linked", "linked pack"].map((text) => agentPictureDigest(Buffer.from(text)))),
      where(),
    );

    expect(found.size).toBe(0);
  });
});

/**
 * The avatar loader behind the routes anyone may call: it decodes a file at
 * most once per version of it, and a named pipe never holds it up.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const compressMaster = vi.hoisted(() =>
  vi.fn(async (_input: Buffer, _maxEdge: number): Promise<Buffer> => {
    throw new Error("cannot decode");
  }),
);

vi.mock("../branding/transcode.js", () => ({ compressMaster }));

const { clearAgentAvatarImageCacheForTests, loadAgentAvatarHttpImage, sniffRasterImageType } =
  await import("./avatar-http-image.js");

let dir = "";

beforeEach(async () => {
  clearAgentAvatarImageCacheForTests();
  compressMaster.mockReset();
  compressMaster.mockRejectedValue(new Error("cannot decode"));
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "avatar-http-image-"));
});

afterEach(async () => {
  clearAgentAvatarImageCacheForTests();
  await fs.rm(dir, { recursive: true, force: true });
});

describe("loadAgentAvatarHttpImage", () => {
  it("does not decode a file that failed to decode again, until the file changes", async () => {
    const file = path.join(dir, "avatar.webp");
    await fs.writeFile(file, "not an image", "utf8");

    await expect(loadAgentAvatarHttpImage(file)).rejects.toThrow("cannot decode");
    await expect(loadAgentAvatarHttpImage(file)).rejects.toThrow("cannot decode");
    expect(compressMaster).toHaveBeenCalledTimes(1);

    const later = new Date(Date.now() + 60_000);
    await fs.utimes(file, later, later);
    await expect(loadAgentAvatarHttpImage(file)).rejects.toThrow("cannot decode");
    expect(compressMaster).toHaveBeenCalledTimes(2);
  });

  it("serves what decodes, and decodes it once", async () => {
    compressMaster.mockResolvedValue(Buffer.from("png-bytes"));
    const file = path.join(dir, "avatar.webp");
    await fs.writeFile(file, "an image", "utf8");

    expect((await loadAgentAvatarHttpImage(file)).contentType).toBe("image/png");
    expect((await loadAgentAvatarHttpImage(file)).data.toString()).toBe("png-bytes");
    expect(compressMaster).toHaveBeenCalledTimes(1);
  });

  it("serves a picture it cannot decode as its own bytes, typed by its magic bytes", async () => {
    const file = path.join(dir, "avatar.webp");
    const bmp = Buffer.concat([Buffer.from("BM", "latin1"), Buffer.alloc(60, 0x80)]);
    await fs.writeFile(file, bmp);

    const image = await loadAgentAvatarHttpImage(file);

    expect(image.contentType).toBe("image/bmp");
    expect(Buffer.compare(image.data, bmp)).toBe(0);
  });

  it.skipIf(process.platform === "win32")("refuses a named pipe at once", async () => {
    const fifo = path.join(dir, "avatar.webp");
    execFileSync("mkfifo", [fifo]);

    const answer = await Promise.race([
      loadAgentAvatarHttpImage(fifo).then(
        () => "served",
        () => "refused",
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 2000)),
    ]);

    expect(answer).toBe("refused");
    expect(compressMaster).not.toHaveBeenCalled();
  });
});

describe("sniffRasterImageType", () => {
  it("names binary picture formats and never text", () => {
    const ftyp = (brand: string) =>
      Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from(`ftyp${brand}`), Buffer.alloc(12)]);
    expect(sniffRasterImageType(ftyp("heic"))).toBe("image/heic");
    expect(sniffRasterImageType(ftyp("avif"))).toBe("image/avif");
    expect(sniffRasterImageType(ftyp("mp42"))).toBeUndefined();
    expect(sniffRasterImageType(Buffer.from([0xff, 0x0a, 0, 0]))).toBe("image/jxl");
    expect(sniffRasterImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined();
    expect(sniffRasterImageType(Buffer.from("password=hunter2"))).toBeUndefined();
    expect(sniffRasterImageType(Buffer.alloc(32))).toBeUndefined();
  });
});

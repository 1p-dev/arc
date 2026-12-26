import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_PICTURE_MAX_EDGE } from "./avatar-sizes.js";
import { AVATAR_UPLOAD_MAX_BYTES, decodeAvatarUploadDataUrl, normaliseAvatarImage } from "./avatar-upload.js";

/**
 * What an agent avatar is made of before a card keeps it (`avatar_set`,
 * `agent.avatar.upload`, a Forge pack): decoded and re-encoded as WebP. An SVG
 * is drawn by librsvg at the size it declares, and what it names outside
 * itself must not be fetched into the picture (security review of 94f637b130,
 * L4): a `file:` reference would read a file of this machine into an image that
 * is then served to anyone.
 */

let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "avatar-upload-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

async function sharpOf() {
  return (await import("sharp")).default;
}

async function centrePixel(webp: Buffer): Promise<[number, number, number]> {
  const sharp = await sharpOf();
  const { data, info } = await sharp(webp).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
  return [data[at], data[at + 1], data[at + 2]];
}

describe("normalising an avatar", () => {
  it("draws an SVG as a raster picture, and loads nothing that the SVG points at outside itself", async () => {
    const sharp = await sharpOf();
    const outsidePicture = path.join(dir, "outside.png");
    fs.writeFileSync(
      outsidePicture,
      await sharp({ create: { width: 8, height: 8, channels: 3, background: "#ff0000" } })
        .png()
        .toBuffer(),
    );
    const svg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="64" height="64">` +
        `<rect width="64" height="64" fill="#ffffff"/>` +
        `<image width="64" height="64" href="file://${outsidePicture}"/>` +
        `<image width="64" height="64" xlink:href="file://${outsidePicture}"/>` +
        `</svg>`,
    );

    const result = await normaliseAvatarImage(svg);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    // A raster, not the document, and the file it named is not in it: the centre is the white the SVG drew, not red.
    expect(result.webp.subarray(0, 4).toString("latin1")).toBe("RIFF");
    expect(result.webp.includes(Buffer.from("<svg"))).toBe(false);
    const [red, green, blue] = await centrePixel(result.webp);
    expect([red, green, blue].every((channel) => channel >= 240)).toBe(true);
  });

  it("keeps a big picture at the full-size bound, as WebP, and refuses what is no picture", async () => {
    const sharp = await sharpOf();
    const big = await sharp({
      create: { width: 3000, height: 2000, channels: 3, background: "#4f46e5" },
    })
      .png()
      .toBuffer();

    const result = await normaliseAvatarImage(big);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const meta = await sharp(result.webp).metadata();
      expect(meta.format).toBe("webp");
      expect(meta.width).toBe(AGENT_PICTURE_MAX_EDGE);
    }
    expect(await normaliseAvatarImage(Buffer.from("just text"))).toMatchObject({
      ok: false,
      error: "unsupported_avatar_format",
    });
  });
});

describe("decoding an uploaded avatar data URL", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("decodes a well-formed base64 image data URL up to the 2 MB limit", () => {
    const payload = Buffer.from("hello-avatar");
    const result = decodeAvatarUploadDataUrl(`data:image/png;base64,${payload.toString("base64")}`);
    expect(result).toEqual({ ok: true, bytes: payload });

    const exact = Buffer.alloc(AVATAR_UPLOAD_MAX_BYTES, 0x41);
    const exactResult = decodeAvatarUploadDataUrl(`data:image/webp;base64,${exact.toString("base64")}`);
    expect(exactResult.ok).toBe(true);
    if (exactResult.ok) {
      expect(exactResult.bytes.length).toBe(AVATAR_UPLOAD_MAX_BYTES);
    }
  });

  it("rejects oversized or malformed base64 payloads before allocating a decoded buffer", () => {
    const bufferFromSpy = vi.spyOn(Buffer, "from");

    const overMaxChars = `data:image/webp;base64,${"A".repeat(Math.ceil(AVATAR_UPLOAD_MAX_BYTES / 3) * 4 + 4)}`;
    expect(decodeAvatarUploadDataUrl(overMaxChars)).toEqual({
      ok: false,
      error: "avatar too large (max 2 MB)",
    });

    for (const bad of [
      "not-a-data-url",
      "data:text/plain;base64,aGk=",
      "data:image/png;base64,",
      "data:image/png;base64,aGk=*",
      "data:image/png;base64,aG k=",
      "data:image/png;base64,aG\nk=",
      "data:image/png;base64,a=Gk=",
      "data:image/png;base64,aGk===",
    ]) {
      expect(decodeAvatarUploadDataUrl(bad), bad).toEqual({
        ok: false,
        error: "invalid dataUrl format",
      });
    }

    expect(bufferFromSpy).not.toHaveBeenCalled();

    // 2 MB + 1 byte still fits the rounded-up base64 character ceiling and is rejected by the decoded byte check.
    const justOver = Buffer.alloc(AVATAR_UPLOAD_MAX_BYTES + 1, 0x41);
    expect(decodeAvatarUploadDataUrl(`data:image/webp;base64,${justOver.toString("base64")}`)).toEqual({
      ok: false,
      error: "avatar too large (max 2 MB)",
    });
  });
});

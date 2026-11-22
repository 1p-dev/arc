import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_PICTURE_MAX_EDGE } from "./avatar-sizes.js";
import { normaliseAvatarImage } from "./avatar-upload.js";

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
    const big = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: "#4f46e5" } })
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

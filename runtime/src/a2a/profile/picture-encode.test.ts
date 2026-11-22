/**
 * What a picture becomes on its way into the shared store: sniffed, decoded and
 * re-encoded as full-color WebP at most `maxEdge` on its long edge, whoever sent
 * it (`picture-encode.ts`). Real sharp, no store: this is the encoder alone.
 *
 * Two halves. The size and color half is the Agents page's complaint, that
 * every picture was kept at 250 px as a 256-color PNG and drawn at up to about
 * 344 CSS pixels (Frank, 21 Nov 2026): an agent's own picture is kept at full
 * size, and EVERYTHING ELSE stays at the peer size by default (the operator's
 * photo and every contact's are named to peers and served without sign-in;
 * security review of 94f637b130, M1). The hostile half is what the re-encode
 * was always for: the bytes are served from this instance's own origin without
 * sign-in, so a polyglot, a decompression bomb, an SVG or a GIF must come out
 * as nothing, at either bound, and no metadata (a photo's location) may stay.
 */

import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { AGENT_PICTURE_MAX_EDGE, PEER_PICTURE_MAX_EDGE } from "../../agents/avatar-sizes.js";
import { PICTURE_MAX_INPUT_PIXELS } from "../../branding/transcode.js";
import { encodeA2aSharedPicture } from "./picture-encode.js";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const ONE_PIXEL_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

async function sharpOf() {
  return (await import("sharp")).default;
}

async function solidPng(width: number, height: number): Promise<Buffer> {
  const sharp = await sharpOf();
  return await sharp({ create: { width, height, channels: 3, background: "#4f46e5" } })
    .png()
    .toBuffer();
}

/** A smooth gradient with far more than 256 distinct colors, the way a face has. */
async function gradientPng(size: number): Promise<Buffer> {
  const sharp = await sharpOf();
  const raw = Buffer.alloc(size * size * 3);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const at = (y * size + x) * 3;
      raw[at] = Math.floor((x * 255) / size);
      raw[at + 1] = Math.floor((y * 255) / size);
      raw[at + 2] = Math.floor(((x + y) * 255) / (2 * size));
    }
  }
  return await sharp(raw, { raw: { width: size, height: size, channels: 3 } })
    .png()
    .toBuffer();
}

async function metadataOf(bytes: Buffer) {
  return await (await sharpOf())(bytes).metadata();
}

async function encoded(bytes: Buffer, maxEdge?: number) {
  const result = await encodeA2aSharedPicture(bytes, maxEdge);
  if (!result.ok) {
    throw new Error(`the picture was refused: ${result.reason}`);
  }
  return result.picture;
}

describe("the size a picture is kept at", () => {
  it("is cut to the peer size on its long edge by DEFAULT, as WebP, keeping its proportions", async () => {
    // What leaves this installation, or is served without sign-in, stays small unless the caller asks for more.
    const picture = await encoded(await solidPng(2000, 1500));

    expect(picture.type.contentType).toBe("image/webp");
    const meta = await metadataOf(picture.bytes);
    expect(meta.width).toBe(PEER_PICTURE_MAX_EDGE);
    expect(meta.height).toBe(188);
  });

  it("is cut to the full-size bound on its long edge when the caller asks for it, as WebP, keeping its proportions", async () => {
    const picture = await encoded(await solidPng(2000, 1500), AGENT_PICTURE_MAX_EDGE);

    expect(picture.type.contentType).toBe("image/webp");
    expect(picture.type.ext).toBe(".webp");
    const meta = await metadataOf(picture.bytes);
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(AGENT_PICTURE_MAX_EDGE);
    expect(meta.height).toBe(768);
  });

  it("cuts a tall picture on its height, which is how a portrait fills the gallery card", async () => {
    const meta = await metadataOf((await encoded(await solidPng(896, 1280), AGENT_PICTURE_MAX_EDGE)).bytes);

    expect(meta.height).toBe(AGENT_PICTURE_MAX_EDGE);
    // 896 * 1024 / 1280 = 716.8, which sharp rounds.
    expect(meta.width).toBeGreaterThanOrEqual(716);
    expect(meta.width).toBeLessThanOrEqual(717);
  });

  it("leaves a smaller picture the size it is: never cut to 250, never enlarged", async () => {
    expect((await metadataOf((await encoded(await solidPng(600, 600), AGENT_PICTURE_MAX_EDGE)).bytes)).width).toBe(600);
    expect((await metadataOf((await encoded(ONE_PIXEL_PNG, AGENT_PICTURE_MAX_EDGE)).bytes)).width).toBe(1);
  });

  it("takes the bound the caller names", async () => {
    const meta = await metadataOf((await encoded(await solidPng(2000, 1000), 400)).bytes);

    expect(meta.width).toBe(400);
    expect(meta.height).toBe(200);
  });

  it("keeps a face's colors instead of quantizing them to a 256-color palette", async () => {
    const sharp = await sharpOf();
    const picture = await encoded(await gradientPng(512), AGENT_PICTURE_MAX_EDGE);

    const { data } = await sharp(picture.bytes).raw().toBuffer({ resolveWithObject: true });
    const colors = new Set<number>();
    for (let at = 0; at + 2 < data.length; at += 3) {
      colors.add((data[at] << 16) | (data[at + 1] << 8) | data[at + 2]);
    }
    // The palette PNG this replaced held at most 256.
    expect(colors.size).toBeGreaterThan(1000);
  });
});

describe("what a picture is refused for, at either bound", () => {
  it("drops the payload behind a PNG header: a polyglot is a small picture and nothing else", async () => {
    const payload = Buffer.from("<script>alert(document.cookie)</script>".repeat(5000));
    const polyglot = Buffer.concat([ONE_PIXEL_PNG, payload]);

    const picture = await encoded(polyglot);

    expect(picture.bytes.includes(Buffer.from("<script>"))).toBe(false);
    expect(picture.bytes.length).toBeLessThan(polyglot.length / 100);
  });

  it("refuses a decompression bomb, a well-formed PNG whose header declares 65535 by 65535", async () => {
    const bomb = Buffer.from(ONE_PIXEL_PNG);
    // IHDR width and height, big-endian, at the fixed offset a PNG puts them.
    bomb.writeUInt32BE(0xffff, 16);
    bomb.writeUInt32BE(0xffff, 20);

    expect(await encodeA2aSharedPicture(bomb)).toMatchObject({ ok: false, reason: "not_transcodable" });
    expect(await encodeA2aSharedPicture(bomb, PEER_PICTURE_MAX_EDGE)).toMatchObject({
      ok: false,
      reason: "not_transcodable",
    });
  });

  it("refuses an SVG, which is a document with script in it, however it is dressed", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>', "utf8");

    expect(await encodeA2aSharedPicture(svg)).toEqual({ ok: false, reason: "not_an_image" });
    // Dressed as a PNG by prefixing its signature: the decode is what says no.
    const dressed = await encodeA2aSharedPicture(Buffer.concat([ONE_PIXEL_PNG.subarray(0, 8), svg]));
    expect(dressed.ok && dressed.picture.bytes.includes(Buffer.from("<script>"))).toBe(false);
  });

  it("refuses a GIF, which nothing here needs animated and every format admitted is another decoder", async () => {
    expect(await encodeA2aSharedPicture(ONE_PIXEL_GIF)).toEqual({ ok: false, reason: "not_an_image" });
  });

  it("refuses what is no picture at all: empty bytes, text, a WAV in a RIFF container, a bare signature", async () => {
    for (const bytes of [
      Buffer.alloc(0),
      Buffer.from("just text, not a picture"),
      Buffer.from("RIFF0000WAVEfmt ", "latin1"),
    ]) {
      expect(await encodeA2aSharedPicture(bytes)).toEqual({ ok: false, reason: "not_an_image" });
    }
    // Eight signature bytes and nothing behind them pass the sniff and fail the decode.
    expect(await encodeA2aSharedPicture(ONE_PIXEL_PNG.subarray(0, 8))).toMatchObject({
      ok: false,
      reason: "not_transcodable",
    });
  });

  it("refuses a VALID picture past the pixel ceiling, quickly, at either bound", async () => {
    // A well-formed 1-bit PNG (every CRC right, every row there) is a few KB however many pixels it declares, so it
    // fits every byte cap an upload or a peer's picture is held to. Only the pixel ceiling stops it.
    const bomb = validOneBitPng(PICTURE_MAX_INPUT_PIXELS_SIDE + 1);
    expect(bomb.length).toBeLessThan(512 * 1024);

    const started = Date.now();
    expect(await encodeA2aSharedPicture(bomb)).toMatchObject({ ok: false, reason: "not_transcodable" });
    expect(await encodeA2aSharedPicture(bomb, AGENT_PICTURE_MAX_EDGE)).toMatchObject({
      ok: false,
      reason: "not_transcodable",
    });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("still takes a big valid picture under the ceiling", async () => {
    const big = validOneBitPng(4096);

    const picture = await encoded(big, AGENT_PICTURE_MAX_EDGE);

    expect((await metadataOf(picture.bytes)).width).toBe(AGENT_PICTURE_MAX_EDGE);
  });

  it("keeps no metadata: a photo's location and camera do not survive the re-encode", async () => {
    const sharp = await sharpOf();
    const photo = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#4f46e5" } })
      .jpeg()
      .withExif({ IFD0: { Make: "Camera Co" }, IFD3: { GPSLatitude: "51/1 30/1 0/1", GPSLatitudeRef: "N" } })
      .toBuffer();
    // Control on the fixture: the input really carries the location.
    expect((await metadataOf(photo)).exif).toBeDefined();

    for (const edge of [PEER_PICTURE_MAX_EDGE, AGENT_PICTURE_MAX_EDGE]) {
      const picture = await encoded(photo, edge);

      const meta = await metadataOf(picture.bytes);
      expect(meta.exif, `at ${edge}`).toBeUndefined();
      expect(picture.bytes.includes(Buffer.from("Camera Co")), `at ${edge}`).toBe(false);
    }
  });
});

/** The side of the largest square picture the encoder will decode (8192 by 8192). */
const PICTURE_MAX_INPUT_PIXELS_SIDE = Math.sqrt(PICTURE_MAX_INPUT_PIXELS);

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

/** A VALID 1-bit grey PNG of `size` by `size`: correct checksums, every row present, a few KB. */
function validOneBitPng(size: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 1; // bit depth
  header[9] = 0; // grey
  const rows = Buffer.alloc((Math.ceil(size / 8) + 1) * size);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlib.deflateSync(rows, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

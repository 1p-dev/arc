/**
 * The sniff that decides what the read route declares a kept picture to be,
 * and the size a preview is judged by. Real encoder output where one is at
 * hand (PNG), hand-built headers for the rest, and the things that must never
 * pass for a picture: SVG, HTML, a PNG signature on its own.
 */
import { describe, expect, it } from "vitest";
import { readPictureInfo, shortSide } from "./image-info.js";
import { jpeg, png, SVG } from "./web-pictures.test-helpers.js";

function webpChunk(chunk: string, payload: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(payload.length);
  const body = Buffer.concat([Buffer.from("WEBP"), Buffer.from(chunk), size, payload]);
  const riff = Buffer.alloc(4);
  riff.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from("RIFF"), riff, body]);
}

function webpLossy(width: number, height: number): Buffer {
  const payload = Buffer.alloc(10);
  payload.set([0x9d, 0x01, 0x2a], 3);
  payload.writeUInt16LE(width, 6);
  payload.writeUInt16LE(height, 8);
  return webpChunk("VP8 ", payload);
}

function webpLossless(width: number, height: number): Buffer {
  const bits = ((width - 1) | ((height - 1) << 14)) >>> 0;
  const payload = Buffer.alloc(5);
  payload[0] = 0x2f;
  payload.writeUInt32LE(bits, 1);
  return webpChunk("VP8L", payload);
}

function webpExtended(width: number, height: number): Buffer {
  const payload = Buffer.alloc(10);
  payload.writeUIntLE(width - 1, 4, 3);
  payload.writeUIntLE(height - 1, 7, 3);
  return webpChunk("VP8X", payload);
}

function gif(width: number, height: number): Buffer {
  const head = Buffer.alloc(13);
  head.write("GIF89a", 0, "latin1");
  head.writeUInt16LE(width, 6);
  head.writeUInt16LE(height, 8);
  return head;
}

describe("readPictureInfo", () => {
  it("reads the four kept types and their sizes", () => {
    expect(readPictureInfo(png(640, 360))).toEqual({ ext: "png", width: 640, height: 360 });
    expect(readPictureInfo(jpeg(1200, 630))).toEqual({ ext: "jpg", width: 1200, height: 630 });
    expect(readPictureInfo(gif(300, 250))).toEqual({ ext: "gif", width: 300, height: 250 });
    expect(readPictureInfo(webpLossy(800, 600))).toEqual({ ext: "webp", width: 800, height: 600 });
    expect(readPictureInfo(webpLossless(1024, 683))).toEqual({ ext: "webp", width: 1024, height: 683 });
    expect(readPictureInfo(webpExtended(4000, 3000))).toEqual({ ext: "webp", width: 4000, height: 3000 });
  });

  it("finds a JPEG's frame header past fill bytes and other segments, and every SOF kind", () => {
    const progressive = jpeg(500, 280);
    progressive[21] = 0xc2;
    expect(readPictureInfo(progressive)).toEqual({ ext: "jpg", width: 500, height: 280 });
    const filled = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xff]), jpeg(64, 48).subarray(3)]);
    expect(readPictureInfo(filled)).toEqual({ ext: "jpg", width: 64, height: 48 });
  });

  it("knows the type but not the size when the head stops short", () => {
    expect(readPictureInfo(jpeg(10, 10).subarray(0, 12))).toEqual({ ext: "jpg" });
    expect(readPictureInfo(png(10, 10).subarray(0, 12))).toEqual({ ext: "png" });
    // A scan before any frame header.
    expect(readPictureInfo(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x04, 0, 0]))).toEqual({ ext: "jpg" });
  });

  it("refuses everything that is not one of the four", () => {
    expect(readPictureInfo(SVG)).toBeNull();
    expect(readPictureInfo(Buffer.from("<!doctype html><html><body>not a picture</body></html>"))).toBeNull();
    expect(readPictureInfo(Buffer.from("\u0089PNG"))).toBeNull();
    expect(readPictureInfo(Buffer.from("RIFF\u0000\u0000\u0000\u0000WAVEfmt "))).toBeNull();
    expect(readPictureInfo(Buffer.alloc(0))).toBeNull();
    // An AVIF, which the store does not keep.
    expect(
      readPictureInfo(Buffer.from("\u0000\u0000\u0000\u001cftypavif\u0000\u0000\u0000\u0000", "latin1")),
    ).toBeNull();
  });

  it("gives no size for a zero dimension", () => {
    expect(readPictureInfo(gif(0, 20))).toEqual({ ext: "gif" });
    expect(shortSide({ ext: "gif" })).toBeUndefined();
    expect(shortSide({ ext: "png", width: 640, height: 199 })).toBe(199);
  });
});

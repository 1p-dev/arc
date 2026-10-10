/**
 * What a fetched picture is, read from its own first bytes: one of the four
 * raster types the store keeps, and its size in pixels when the header says.
 *
 * SNIFFED, NOT TRUSTED. A server's `content-type` is a claim about bytes this
 * instance is about to serve from its own origin, so the magic numbers decide
 * the type the route declares, and anything that is not a JPEG, PNG, GIF or
 * WebP (an SVG, an HTML page, a polyglot that does not start as a picture) is
 * no picture at all. Nothing here decodes the image: the header is read, the
 * bytes are kept as sent, and the browser that would have loaded the original
 * decodes them as it would have.
 */

import type { WebPictureExt } from "./files.js";

export type PictureInfo = {
  ext: WebPictureExt;
  /** Pixels, when the header names them. */
  width?: number;
  height?: number;
};

function ascii(bytes: Buffer, start: number, end: number): string {
  return bytes.toString("latin1", start, end);
}

function sized(ext: WebPictureExt, width: number, height: number): PictureInfo {
  return width > 0 && height > 0 ? { ext, width, height } : { ext };
}

function jpegSize(bytes: Buffer): { width: number; height: number } | null {
  let at = 2;
  while (at + 3 < bytes.length) {
    if (bytes[at] !== 0xff) {
      return null;
    }
    // Fill bytes before a marker.
    let marker = bytes[at + 1];
    while (marker === 0xff && at + 2 < bytes.length) {
      at += 1;
      marker = bytes[at + 1];
    }
    if (marker === undefined) {
      return null;
    }
    // Markers that stand alone: the start, a restart, TEM.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    // The scan or the end before any frame header: the size is not in the head.
    if (marker === 0xda || marker === 0xd9) {
      return null;
    }
    if (at + 4 > bytes.length) {
      return null;
    }
    const length = bytes.readUInt16BE(at + 2);
    if (length < 2) {
      return null;
    }
    // A start of frame: every SOFn except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > bytes.length) {
        return null;
      }
      return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    }
    at += 2 + length;
  }
  return null;
}

function webpInfo(bytes: Buffer): PictureInfo {
  const chunk = ascii(bytes, 12, 16);
  if (chunk === "VP8 " && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return sized("webp", bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
  }
  if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
    const b0 = bytes[21] ?? 0;
    const b1 = bytes[22] ?? 0;
    const b2 = bytes[23] ?? 0;
    const b3 = bytes[24] ?? 0;
    const width = 1 + (((b1 & 0x3f) << 8) | b0);
    const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    return sized("webp", width, height);
  }
  if (chunk === "VP8X" && bytes.length >= 30) {
    return sized("webp", 1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3));
  }
  return { ext: "webp" };
}

/** The picture these bytes are, or null when they are not one the store keeps. */
export function readPictureInfo(bytes: Buffer): PictureInfo | null {
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a) {
    return bytes.length >= 24 && ascii(bytes, 12, 16) === "IHDR"
      ? sized("png", bytes.readUInt32BE(16), bytes.readUInt32BE(20))
      : { ext: "png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    const size = jpegSize(bytes);
    return size ? sized("jpg", size.width, size.height) : { ext: "jpg" };
  }
  if (bytes.length >= 10 && (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a")) {
    return sized("gif", bytes.readUInt16LE(6), bytes.readUInt16LE(8));
  }
  if (bytes.length >= 16 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") {
    return webpInfo(bytes);
  }
  return null;
}

/** The shorter side in pixels, when both are known. */
export function shortSide(info: PictureInfo): number | undefined {
  return info.width !== undefined && info.height !== undefined ? Math.min(info.width, info.height) : undefined;
}

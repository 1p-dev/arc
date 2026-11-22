import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { compressMaster } from "../branding/transcode.js";
import { PEER_PICTURE_MAX_EDGE } from "./avatar-sizes.js";

const AGENT_AVATAR_CACHE_LIMIT = 256;

/**
 * Read-only, non-blocking and never through a link: a named pipe opens at once
 * instead of waiting for a writer, and a link at the picture's path is refused
 * (`ELOOP`) rather than followed to a file elsewhere. Every avatar this loads
 * is a plain file this runtime wrote.
 */
export const AVATAR_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | fsConstants.O_NONBLOCK;

export type AgentAvatarHttpImage = {
  data: Buffer;
  contentType: string;
  /**
   * The source file's stat, carried out with the derivative so the HTTP route
   * can build the cache validators (#659) from the identity this entry was
   * keyed on, rather than re-statting a file that may have moved underneath it.
   */
  modifiedMs: number;
  sourceSize: number;
};

const resizedAvatarCache = new Map<string, Promise<AgentAvatarHttpImage>>();

const ISO_MEDIA_IMAGE_BRANDS: Readonly<Record<string, string>> = {
  avif: "image/avif",
  avis: "image/avif",
  heic: "image/heic",
  heix: "image/heic",
  hevc: "image/heic",
  hevx: "image/heic",
  heim: "image/heic",
  heis: "image/heic",
  mif1: "image/heif",
  msf1: "image/heif",
};

/**
 * The raster image type a file's magic bytes name, or undefined. Never SVG,
 * which is text and can carry script: only binary picture formats.
 */
export function sniffRasterImageType(bytes: Buffer): string | undefined {
  const ascii = (start: number, end: number) => bytes.toString("latin1", start, end);
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) {
    return "image/gif";
  }
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    return "image/webp";
  }
  if (bytes.length >= 4 && (ascii(0, 4) === "II*\0" || ascii(0, 4) === "MM\0*")) {
    return "image/tiff";
  }
  if (bytes.length >= 14 && ascii(0, 2) === "BM") {
    return "image/bmp";
  }
  if (
    bytes.length >= 22 &&
    bytes.readUInt16LE(0) === 0 &&
    (bytes.readUInt16LE(2) === 1 || bytes.readUInt16LE(2) === 2)
  ) {
    // An icon (1) or cursor (2) directory: one to 255 entries, the first with
    // its reserved byte zero and its image inside the file.
    const count = bytes.readUInt16LE(4);
    const offset = bytes.readUInt32LE(18);
    const plausible = count >= 1 && count <= 255 && bytes[9] === 0 && offset >= 6 + 16 * count && offset < bytes.length;
    return plausible ? "image/x-icon" : undefined;
  }
  if (bytes.length >= 12 && ascii(4, 8) === "ftyp") {
    return ISO_MEDIA_IMAGE_BRANDS[ascii(8, 12)];
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0x0a) {
    return "image/jxl";
  }
  if (bytes.length >= 12 && bytes.readUInt32BE(0) === 0x0c && ascii(4, 8) === "JXL ") {
    return "image/jxl";
  }
  if (bytes.length >= 12 && bytes.readUInt32BE(0) === 0x0c && ascii(4, 8) === "jP  ") {
    return "image/jp2";
  }
  return undefined;
}

function rememberAvatar(cacheKey: string, imagePromise: Promise<AgentAvatarHttpImage>): Promise<AgentAvatarHttpImage> {
  resizedAvatarCache.set(cacheKey, imagePromise);
  while (resizedAvatarCache.size > AGENT_AVATAR_CACHE_LIMIT) {
    const oldestKey = resizedAvatarCache.keys().next().value;
    if (typeof oldestKey !== "string") {
      break;
    }
    resizedAvatarCache.delete(oldestKey);
  }
  return imagePromise;
}

/**
 * Lazily returns a PNG derivative for an agent avatar at most
 * `PEER_PICTURE_MAX_EDGE` on its longer side, the size that goes outside: to a
 * peer and to another service such as Slack, whatever size the kept picture is
 * (`avatar-sizes.ts`). The source file
 * remains untouched, so existing avatars are upgraded by their normal URL load
 * without a migration or re-upload. A source change (its file, mtime or size)
 * creates a fresh cache entry; concurrent requests share the same transform.
 *
 * The derivative, or, for a picture the decoder cannot read, the file's own
 * bytes under the image type its magic bytes name. Anything else throws: the
 * avatar routes answer without sign-in, so a file that is not a picture is
 * never sent, whatever its name says it is.
 *
 * Given a path, the file is opened here; given an open handle (the route's,
 * after its containment check), it is stat'd and read through that handle,
 * which the caller closes.
 */
export async function loadAgentAvatarHttpImage(source: string | FileHandle): Promise<AgentAvatarHttpImage> {
  // Non-blocking, so a named pipe at the path opens at once and is refused as
  // not a file below, rather than holding a thread until something writes.
  const handle = typeof source === "string" ? await fs.open(source, AVATAR_OPEN_FLAGS) : source;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("not a file");
    }
    const cacheKey = `${stat.dev}:${stat.ino}\0${stat.mtimeMs}\0${stat.size}`;
    const cached = resizedAvatarCache.get(cacheKey);
    if (cached) {
      return await cached;
    }
    const stamp = { modifiedMs: stat.mtimeMs, sourceSize: stat.size };
    let decodeFailed = false;
    const imagePromise = (async () => {
      const bytes = await handle.readFile();
      try {
        return { data: await compressMaster(bytes, PEER_PICTURE_MAX_EDGE), contentType: "image/png", ...stamp };
      } catch (error) {
        // An image the decoder cannot read (BMP, ICO, HEIC, JPEG XL or JPEG
        // 2000 in this build) is still a picture a browser may show: its own
        // bytes, under the type its magic bytes name. Anything else is no
        // avatar. Every writer now saves a re-encoded WebP and refuses these
        // formats (`normaliseAvatarImage`, avatar-upload.ts), so this serves
        // only avatars saved before that, and restores of them, which must
        // not disappear.
        const sniffed = sniffRasterImageType(bytes);
        if (sniffed) {
          return { data: bytes, contentType: sniffed, ...stamp };
        }
        decodeFailed = true;
        throw error;
      }
    })();
    try {
      return await rememberAvatar(cacheKey, imagePromise);
    } catch (error) {
      // A file that does not decode stays remembered under its identity, so
      // asking again (anyone may) does not read and decode it again until it
      // changes. A failed read is not remembered: it may pass next time.
      if (!decodeFailed) {
        resizedAvatarCache.delete(cacheKey);
      }
      throw error;
    }
  } finally {
    if (typeof source === "string") {
      await handle.close();
    }
  }
}

export function clearAgentAvatarImageCacheForTests(): void {
  resizedAvatarCache.clear();
}

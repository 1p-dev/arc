/**
 * The pictures this build ships that an agent's built-in picture is made from,
 * found by the digest a card records for what its picture was made from.
 *
 * WHY BY DIGEST. A card keeps only the re-encoded file and the digest of the
 * bytes it was made from (`flowdown/runtime/agent-card-picture.ts`), never the
 * original. For a picture the platform chose, the original is a file in this
 * build, so a card's picture can be made again from it, at a new size, without
 * asking anyone: that is what `migrations/2026-11-21-agent-pictures-full-size.ts`
 * does. A picture whose digest matches no shipped file (an upload, a pack the
 * operator installed) cannot be, and is left as it is.
 *
 * WHAT IS SHIPPED, in three places: the core and domain assets beside the pool
 * (`assets/avatars/`), the spare-avatar pool (`assets/avatars/pool/`), and the
 * bundled catalogue's pack avatars (`assets/templates/packs/<id>/avatar.*`).
 * The `legacy/` folder holds archived originals nothing reads, so it is not
 * looked in. The harnesses' marks (`assets/avatars/harnesses/`) are not here: a
 * harness agent's picture is drawn from its mark and tint
 * (`agents/agent-harness/picture-draw.ts`) and records the digest of those, not
 * of the mark's file, so no card's digest ever names one; a seeded harness
 * agent's picture follows its drawing on every boot instead.
 *
 * Every directory comes from the canon's resolvers, never a path of ours.
 */

import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveAvatarAssetsDir, resolveAvatarPoolDir } from "../canon/avatar-assets.js";
import { resolvePlayerOneBundledTemplatesDir } from "../canon/bundled-templates.js";
import { agentPictureDigest } from "../flowdown/runtime/agent-card-names.js";

/** Where a build's pictures are, as the canon resolves them. */
export type BundledPictureLocations = { assetsDir: string; poolDir: string; templatesDir: string };

export function bundledPictureLocations(): BundledPictureLocations {
  return {
    assetsDir: resolveAvatarAssetsDir(),
    poolDir: resolveAvatarPoolDir(),
    templatesDir: resolvePlayerOneBundledTemplatesDir(),
  };
}

/** No shipped picture is anywhere near this: a file past it is not one. */
const SOURCE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Read-only, never through a link, and without blocking: a link swapped in for
 * a file after the folder was listed, or a named pipe, is refused or opens at
 * once instead of reading a file elsewhere or holding the boot.
 */
const SOURCE_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | fsConstants.O_NONBLOCK;

/**
 * The bytes of one shipped file, or null when it is not a plain file of a
 * sensible size. Opens ONCE and checks and reads through that handle, so what
 * was checked is what is read: a path checked and then read by path can be
 * swapped between the two.
 */
export async function readShippedPictureFile(file: string): Promise<Buffer | null> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(file, SOURCE_OPEN_FLAGS);
    const info = await handle.stat();
    if (!info.isFile() || info.size > SOURCE_MAX_BYTES) {
      return null;
    }
    return await handle.readFile();
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

const PICTURE_FILE = /\.(webp|png|jpe?g)$/i;
const PACK_AVATAR_FILE = /^avatar\.(webp|png|jpe?g)$/i;

async function filesIn(dir: string, accept: RegExp): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    // `isFile` is false for a link, so nothing but a real file is read.
    return entries
      .filter((entry) => entry.isFile() && accept.test(entry.name))
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

async function packAvatarFiles(templatesDir: string): Promise<string[]> {
  const packsDir = path.join(templatesDir, "packs");
  let packs: string[];
  try {
    packs = (await fs.readdir(packsDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const pack of packs) {
    found.push(...(await filesIn(path.join(packsDir, pack), PACK_AVATAR_FILE)));
  }
  return found;
}

/** Every shipped picture file, in the order the places above are named. */
async function shippedPictureFiles(where: BundledPictureLocations): Promise<string[]> {
  return [
    ...(await filesIn(where.assetsDir, PICTURE_FILE)),
    ...(await filesIn(where.poolDir, PICTURE_FILE)),
    ...(await packAvatarFiles(where.templatesDir)),
  ];
}

/**
 * The shipped file behind each wanted digest, as its bytes, for the digests
 * this build has one for. Reads one file at a time and stops as soon as every
 * wanted digest is found, so asking for none reads nothing.
 */
export async function readBundledPictureSources(
  wanted: ReadonlySet<string>,
  where: BundledPictureLocations = bundledPictureLocations(),
): Promise<Map<string, Buffer>> {
  const found = new Map<string, Buffer>();
  if (wanted.size === 0) {
    return found;
  }
  for (const file of await shippedPictureFiles(where)) {
    const bytes = await readShippedPictureFile(file);
    if (bytes) {
      const digest = agentPictureDigest(bytes);
      if (wanted.has(digest) && !found.has(digest)) {
        found.set(digest, bytes);
      }
    }
    if (found.size === wanted.size) {
      break;
    }
  }
  return found;
}

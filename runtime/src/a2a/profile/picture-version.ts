/**
 * Which picture an instance means, as a short content hash, so the other side
 * can tell a changed picture from the one it already keeps without fetching it.
 *
 * WHY. A picture that crosses to another instance is imported once and kept
 * (`peer-picture.ts`, the share card in `service.ts`), so for a long time a
 * changed face never arrived: the path an agent or the operator is served at
 * does not change when the picture does, and fetching it again on every
 * message would make this instance a tracking pixel run on the peer's behalf.
 * The sender now names the picture's version beside its path (the wire
 * author's `avatarVersion`, the card's `pictureVersion`), and the receiver
 * fetches again only when that differs from the version it stored with its
 * copy (`avatar-store.ts`). An unchanged version costs nothing; a changed one
 * is one fetch, and the new copy replaces the old under the same key.
 *
 * A HASH OF THE SENDER'S FILE, not of what the receiver keeps: the receiver
 * re-encodes every picture (`picture-encode.ts`), so its bytes never hash the
 * same, and the version is only ever compared with another version the same
 * sender gave. Base64url SHA-256, cut to 22 characters (132 bits): no two
 * pictures anybody will ever swap between share one, and it says nothing about
 * the picture but that it changed.
 *
 * CHEAP ON THE HOT PATH. The sender names its picture on every message, so the
 * hash of a file is remembered against its size and modification time and
 * worked out again only when either moves: one stat per message, one read per
 * change.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import { A2A_PICTURE_VERSION_PATTERN } from "./avatar-store.js";

const VERSION_CHARS = 22;

/** How many files' versions are remembered: every agent here, and the operator. */
const FILE_VERSION_MEMORY_MAX = 256;

const fileVersions = new Map<string, { stamp: string; version: string }>();

/** The version of a picture's bytes. */
export function a2aPictureVersionOfBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("base64url").slice(0, VERSION_CHARS);
}

/**
 * The version of the picture in a file, or undefined when it cannot be read
 * (gone, unreadable): no version is sent, and the other side keeps what it has.
 */
export function a2aPictureVersionOfFile(filePath: string): string | undefined {
  let stamp: string;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return undefined;
    }
    stamp = `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return undefined;
  }
  const known = fileVersions.get(filePath);
  if (known?.stamp === stamp) {
    return known.version;
  }
  let version: string;
  try {
    version = a2aPictureVersionOfBytes(fs.readFileSync(filePath));
  } catch {
    return undefined;
  }
  fileVersions.delete(filePath);
  fileVersions.set(filePath, { stamp, version });
  while (fileVersions.size > FILE_VERSION_MEMORY_MAX) {
    const oldest = fileVersions.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    fileVersions.delete(oldest);
  }
  return version;
}

/**
 * A usable version from somebody else, or nothing. Refused rather than
 * repaired, like a subject id: a repaired version names another picture.
 */
export function readA2aPictureVersion(value: unknown): string | undefined {
  return typeof value === "string" && A2A_PICTURE_VERSION_PATTERN.test(value) ? value : undefined;
}

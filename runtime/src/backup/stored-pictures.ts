// A picture from the shared store (`a2a/profile/avatar-store.ts`) on its way
// into a backup and back out of one: the file handling the contact list's
// pictures (`contact-list-pictures.ts`) and an agent's card
// (`agent-card-pack.ts`) share.
//
// OUT: the stored file as it is, already re-encoded when it was filed, read
// from one handle opened without following a link. A picture that cannot be
// read is left out and the rest of the entity still packs.
//
// IN: a backup is untrusted input. A staged picture is read without following
// a link, as a regular file inside its entity's own staging folder, held to the
// upload's 2 MB, and its name is derived here, never taken from the archive.
// What it holds is never kept as it arrived: the contact picture pipeline
// (`a2a/profile/picture-encode.ts`) sniffs and re-encodes it, so a non-image is
// refused and a polyglot or a decompression bomb does not survive. A store
// file it replaces is remembered, so a failed import puts it back.

import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  A2A_SHARED_AVATAR_TYPES,
  a2aSharedAvatarPath,
  findA2aSharedAvatar,
  readA2aSharedAvatarVersion,
  removeA2aSharedAvatar,
  writeA2aSharedAvatar,
} from "../a2a/profile/avatar-store.js";
import { encodeA2aSharedPicture } from "../a2a/profile/picture-encode.js";
import { readSafeExistingFileBytesAsync } from "../knowledge/memory-space-safe-read.js";
import { AVATAR_MAX_BYTES } from "../shared/avatar-policy.js";
import type { ApplyContext } from "./apply-types.js";
import type { ZipPartWriter } from "./zip-stream.js";

/**
 * Append the picture stored under `key` as `<archiveBase><ext>`. The archive
 * name when it was appended; null when there is none, or it is not a regular
 * file, or it is larger than any picture the store writes.
 */
export async function appendStoredPicture(
  writer: ZipPartWriter,
  key: string,
  archiveBase: string,
): Promise<string | null> {
  const found = findA2aSharedAvatar(key);
  const type = found ? A2A_SHARED_AVATAR_TYPES.find((entry) => entry.contentType === found.contentType) : undefined;
  if (!found || !type) {
    return null;
  }
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    // Never through a link, and read from this one handle from here on.
    handle = await open(found.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > AVATAR_MAX_BYTES) {
      return null;
    }
    const name = `${archiveBase}${type.ext}`;
    await writer.appendHandle(handle, info.size, name);
    return name;
  } finally {
    await handle.close();
  }
}

/**
 * The bytes of the picture staged as `<relBase><ext>` under the staging root
 * (one of the three picture extensions), or null when there is none or it is
 * not one a restore reads: outside the root, a link anywhere on the way, not a
 * regular file, or over the upload's 2 MB.
 */
export async function readStagedPicture(stagingRoot: string, relBase: string): Promise<Buffer | null> {
  for (const type of A2A_SHARED_AVATAR_TYPES) {
    try {
      const bytes = await readSafeExistingFileBytesAsync(
        stagingRoot,
        join(stagingRoot, `${relBase}${type.ext}`),
        "unsafe_backup_picture",
        "unreadable_backup_picture",
        AVATAR_MAX_BYTES,
      );
      if (bytes) {
        return bytes;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Remember what the store holds under `key` now, so a failed import puts it
 * back: the same picture with its version, or none.
 */
export async function rememberStoredPictureForUndo(ctx: Pick<ApplyContext, "fsUndo">, key: string): Promise<void> {
  if (!ctx.fsUndo) {
    return;
  }
  const found = findA2aSharedAvatar(key);
  const type = found ? A2A_SHARED_AVATAR_TYPES.find((entry) => entry.contentType === found.contentType) : undefined;
  const previous =
    found && type ? { bytes: await readFile(found.filePath), type, version: readA2aSharedAvatarVersion(key) } : null;
  ctx.fsUndo.push(async () => {
    if (previous) {
      await writeA2aSharedAvatar({
        key,
        bytes: previous.bytes,
        type: previous.type,
        ...(previous.version ? { version: previous.version } : {}),
      });
    } else {
      await removeA2aSharedAvatar(key);
    }
  });
}

/**
 * File picture bytes from a backup under `key`, re-encoded. The stored path
 * (`a2aSharedAvatarPath`) when it was filed; null when the bytes are not an
 * image the store keeps, or the store refused the write. `maxEdge` is the
 * encoder's bound: the peer size unless the picture is a local agent's own
 * (`AGENT_PICTURE_MAX_EDGE`), so a restore never makes a picture that leaves
 * the installation bigger than it was.
 */
export async function fileRestoredPicture(
  ctx: Pick<ApplyContext, "fsUndo">,
  key: string,
  bytes: Buffer,
  maxEdge?: number,
): Promise<string | null> {
  const encoded = await encodeA2aSharedPicture(bytes, maxEdge);
  if (!encoded.ok) {
    return null;
  }
  await rememberStoredPictureForUndo(ctx, key);
  const stored = await writeA2aSharedAvatar({ key, bytes: encoded.picture.bytes, type: encoded.picture.type });
  return stored ? a2aSharedAvatarPath(key, stored.modifiedMs) : null;
}

// A chat's own picture on its way into a backup and back out of one.
//
// OUT: an icon travels by its validated name; an image travels beside the chat
// bundle as `chats/<segment>/picture.webp`, read from the chat picture store
// without following a link. The source's local filename never enters the
// archive.
//
// IN: a backup is untrusted input. An icon is checked by the same rule as when
// a person sets one (`normalizeChatIconName`). An image path must stay inside
// this chat's own staging folder (`chats/<segment>/`), is read without
// following a link (`readSafeExistingFileBytesAsync`), and is checked and
// re-encoded through the single picture pipeline (`checkAndEncodePictureImage`)
// before being saved under a fresh random name (`writeChatPictureFile`). Any
// bad, oversized, missing or escaping picture is left out and the chat still
// restores with its letters.

import { resolve, sep } from "node:path";
import { checkAndEncodePictureImage, PictureImageError } from "../agents/picture-image.js";
import { normalizeInitialsAvatarValue } from "../canon/initials-avatar.js";
import { readSafeExistingFileBytesAsync } from "../knowledge/memory-space-safe-read.js";
import { getTaggedLogger } from "../logging/tagged-log.js";
import {
  readChatPictureFile,
  removeUnneededChatPictureFile,
  settleChatPictureFile,
  writeChatPictureFile,
} from "../sidebar/chat-picture-files.js";
import {
  normalizeChatIconName,
  readStoredChatPicture,
  restoreChatPictureOnRow,
  type StoredChatPicture,
} from "../sidebar/chat-picture.js";
import type { ApplyContext } from "./apply-types.js";
import { isSafeRelativePath } from "./full-contracts.js";
import { flowArchiveSegment } from "./pack-flows.js";
import type { ZipPartWriter } from "./zip-stream.js";

/** The image filename stored beside `chat.json` inside `chats/<segment>/`. */
export const CHAT_PICTURE_FILENAME = "picture.webp";

export type ChatBundlePicture =
  | { kind: "icon"; value: string }
  | { kind: "image"; path: string }
  | { kind: "initials"; value: string };

const NO_PICTURE: StoredChatPicture = { avatarKind: null, avatarValue: null };

/**
 * Pack a chat's own picture beside its bundle, answering the bundle's `picture`
 * descriptor, or undefined when the chat wears its letters or its image file is
 * unreadable. Works with both `ZipPartWriter` and `SizingPartWriter`.
 */
export async function packChatPicture(params: {
  sessionKey: string;
  segment: string;
  writer: ZipPartWriter;
}): Promise<ChatBundlePicture | undefined> {
  const stored = readStoredChatPicture(params.sessionKey);
  if (stored.avatarKind === "icon" && stored.avatarValue) {
    const icon = normalizeChatIconName(stored.avatarValue);
    return icon ? { kind: "icon", value: icon } : undefined;
  }
  if (stored.avatarKind === "image" && stored.avatarValue) {
    const bytes = await readChatPictureFile(stored.avatarValue);
    if (!bytes) {
      return undefined;
    }
    const archivePath = `chats/${params.segment}/${CHAT_PICTURE_FILENAME}`;
    await params.writer.append(archivePath, bytes);
    return { kind: "image", path: archivePath };
  }
  if (stored.avatarKind === "initials" && stored.avatarValue) {
    const value = normalizeInitialsAvatarValue(stored.avatarValue);
    return value ? { kind: "initials", value } : undefined;
  }
  return undefined;
}

/**
 * Resolve a staged chat picture path strictly inside this chat's own folder
 * (`<stagingDir>/chats/<segment>/`), or null when the path is malformed or
 * points anywhere else.
 */
function resolveChatPictureInStaging(
  stagingDir: string,
  segment: string,
  relPath: unknown,
): {
  chatDir: string;
  candidate: string;
} | null {
  if (
    typeof relPath !== "string" ||
    relPath.length === 0 ||
    relPath.includes("\\") ||
    relPath.includes("\0") ||
    !isSafeRelativePath(relPath)
  ) {
    return null;
  }
  const stagingRoot = resolve(stagingDir);
  const chatDir = resolve(stagingRoot, "chats", segment);
  // path-comparison-allow: strict lexical escape check on chat segment joined onto stagingRoot built here
  if (!chatDir.startsWith(stagingRoot + sep)) {
    return null;
  }
  const candidate = resolve(stagingRoot, relPath);
  // path-comparison-allow: strict lexical escape check on untrusted backup relPath joined onto stagingRoot
  if (!candidate.startsWith(chatDir + sep)) {
    return null;
  }
  return { chatDir, candidate };
}

/**
 * Validate and materialize a bundle's picture entry. An invalid, oversized,
 * missing, symlinked or escaping picture yields `NO_PICTURE` with
 * `rejected: true` so the chat still restores with its letters.
 */
async function resolveRestoredChatPicture(params: {
  stagingDir: string;
  segment: string;
  picture: unknown;
}): Promise<{ next: StoredChatPicture; rejected: boolean }> {
  if (params.picture === undefined || params.picture === null) {
    return { next: NO_PICTURE, rejected: false };
  }
  if (typeof params.picture !== "object" || Array.isArray(params.picture)) {
    return { next: NO_PICTURE, rejected: true };
  }
  const raw = params.picture as Record<string, unknown>;
  if (raw.kind === "initials") {
    if (raw.value === undefined || raw.value === null || (typeof raw.value === "string" && !raw.value.trim())) {
      return { next: NO_PICTURE, rejected: false };
    }
    const value = normalizeInitialsAvatarValue(raw.value);
    return value
      ? { next: { avatarKind: "initials", avatarValue: value }, rejected: false }
      : { next: NO_PICTURE, rejected: true };
  }
  if (raw.kind === "icon") {
    const icon = normalizeChatIconName(raw.value);
    return icon
      ? { next: { avatarKind: "icon", avatarValue: icon }, rejected: false }
      : { next: NO_PICTURE, rejected: true };
  }
  if (raw.kind !== "image") {
    return { next: NO_PICTURE, rejected: true };
  }
  const located = resolveChatPictureInStaging(params.stagingDir, params.segment, raw.path);
  if (!located) {
    return { next: NO_PICTURE, rejected: true };
  }
  let webp: Buffer;
  try {
    webp = await checkAndEncodePictureImage(async (maxBytes) => {
      try {
        const bytes = await readSafeExistingFileBytesAsync(
          located.chatDir,
          located.candidate,
          "unsafe_chat_picture",
          "unreadable_chat_picture",
          maxBytes,
        );
        if (bytes === null) {
          throw new PictureImageError("invalid", "Chat picture file is missing.");
        }
        return bytes;
      } catch (error) {
        if (error instanceof PictureImageError) {
          throw error;
        }
        const causeCode = (error as { cause?: NodeJS.ErrnoException } | undefined)?.cause?.code;
        if (causeCode === "EFBIG") {
          return null;
        }
        throw new PictureImageError("invalid", "Chat picture file could not be read safely.");
      }
    });
  } catch (error) {
    if (error instanceof PictureImageError) {
      return { next: NO_PICTURE, rejected: true };
    }
    throw error;
  }
  const name = await writeChatPictureFile(webp);
  return { next: { avatarKind: "image", avatarValue: name }, rejected: false };
}

/**
 * Restore the picture carried by a chat bundle onto `targetKey`, registering
 * undo and post-commit cleanup closures so a failed import leaves no file
 * behind and a replaced picture's old file is removed once committed.
 */
export async function restoreChatPicture(params: {
  bundle: { sessionKey: string; picture?: unknown };
  targetKey: string;
  ctx: Pick<ApplyContext, "stagingDir" | "fsUndo" | "fsCleanup">;
}): Promise<void> {
  const segment = flowArchiveSegment(params.bundle.sessionKey);
  const { next, rejected } = await resolveRestoredChatPicture({
    stagingDir: params.ctx.stagingDir,
    segment,
    picture: params.bundle.picture,
  });
  const added = next.avatarKind === "image" ? next.avatarValue : null;
  const deferReplaced = Boolean(params.ctx.fsUndo || params.ctx.fsCleanup);
  let saved: { before: StoredChatPicture; changed: boolean; releaseReplaced?: () => void } | null = null;
  try {
    saved = await restoreChatPictureOnRow(params.targetKey, next, { holdReplaced: deferReplaced });
  } finally {
    if (added) {
      settleChatPictureFile(added);
      if (!saved?.changed) {
        await removeUnneededChatPictureFile(added).catch(() => undefined);
      }
    }
  }
  if (saved.changed) {
    const previous = saved.before;
    const replaced = previous.avatarKind === "image" ? previous.avatarValue : null;
    const releaseReplaced = saved.releaseReplaced;
    let handedOff = false;
    try {
      if (params.ctx.fsUndo) {
        handedOff = true;
        params.ctx.fsUndo.push(async () => {
          try {
            await restoreChatPictureOnRow(params.targetKey, previous, {
              expected: next,
              emit: false,
            }).catch(() => undefined);
          } finally {
            releaseReplaced?.();
          }
          if (added) {
            await removeUnneededChatPictureFile(added).catch(() => undefined);
          }
          if (replaced && replaced !== added) {
            await removeUnneededChatPictureFile(replaced).catch(() => undefined);
          }
        });
      }
      if (replaced && replaced !== added) {
        if (params.ctx.fsCleanup) {
          handedOff = true;
          params.ctx.fsCleanup.push(async () => {
            releaseReplaced?.();
            await removeUnneededChatPictureFile(replaced).catch(() => undefined);
          });
        } else if (!params.ctx.fsUndo) {
          releaseReplaced?.();
          await removeUnneededChatPictureFile(replaced).catch(() => undefined);
        }
      }
    } finally {
      if (!handedOff) {
        releaseReplaced?.();
      }
    }
  } else {
    saved.releaseReplaced?.();
  }
  if (rejected) {
    getTaggedLogger("backup-import").warn(
      { evt: "chat-picture-skipped", sessionKey: params.targetKey },
      "chat imported without its picture; the backup picture did not pass validation",
    );
  }
}

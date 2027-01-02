import { AVATAR_UPLOAD_MAX_BYTES, decodeAvatarUploadDataUrl } from "../agents/avatar-upload.js";
import {
  checkAndEncodePictureImage,
  PICTURE_IMAGE_INVALID_MESSAGE,
  PictureImageError,
  type PictureImageReader,
} from "../agents/picture-image.js";
import { normalizeInitialsAvatarValue } from "../canon/initials-avatar.js";
import { ACTIVE_SESSION_INDEX_WHERE } from "../chat-catalog/live-row.js";
import { resolveStateDir } from "../config/paths.js";
import { emitSessionIndexUpdated } from "../infra/domain-events/publishers.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import { configureProjectAvatarStorage, ensureProjectIconAssets } from "../projects/avatars.js";
import { normalizeProjectAvatar } from "../projects/store.js";
import { chatPictureFields, type SidebarChatPicture } from "./chat-picture-fields.js";
import {
  holdChatPictureFile,
  removeUnneededChatPictureFile,
  scheduleChatPictureSweep,
  settleChatPictureFile,
  writeChatPictureFile,
} from "./chat-picture-files.js";

/** Answers an image's bytes, or null when there are more than `maxBytes`. */
export type ImageReader = PictureImageReader;

/** What somebody picks. `initials` with no value takes a chosen picture off again. */
export type ChatPictureChoice =
  | { kind: "initials"; value?: string | null }
  | { kind: "icon"; value: string }
  /** A person's image: a base64 `data:image/...` address, as the crop dialog makes it. */
  | { kind: "image"; dataUrl: string }
  /** An agent's image: the file it named. */
  | { kind: "image"; read: ImageReader };

/** A refusal in words for the person or the agent who asked. */
export class ChatPictureError extends Error {}

export type StoredChatPicture = { avatarKind: "initials" | "icon" | "image" | null; avatarValue: string | null };

type Stored = StoredChatPicture;

/** Validated icon name by the project's rule (`lucide:`, `mdi:`, `ph:`, `tabler:`), or null when not one. */
export function normalizeChatIconName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  try {
    const icon = normalizeProjectAvatar({ kind: "icon", value });
    return icon.kind === "icon" ? icon.value : null;
  } catch {
    return null;
  }
}

/** An icon by the project's rule: one of Arc's own, or one from its icon sets that this instance could fetch. */
async function iconOf(value: string): Promise<Stored> {
  const name = normalizeChatIconName(value);
  if (!name) {
    throw new ChatPictureError("That is not an icon name. Use lucide:<name>, mdi:<name>, ph:<name> or tabler:<name>.");
  }
  if (!name.startsWith("lucide:")) {
    configureProjectAvatarStorage(resolveStateDir(process.env));
    const available = await ensureProjectIconAssets([name]).catch(() => []);
    if (available.length === 0) {
      throw new ChatPictureError(`The icon ${name} could not be found.`);
    }
  }
  return { avatarKind: "icon", avatarValue: name };
}

function initialsOf(value: string | null | undefined): Stored {
  if (value === undefined || value === null || !value.trim()) {
    return { avatarKind: null, avatarValue: null };
  }
  const normalized = normalizeInitialsAvatarValue(value);
  if (!normalized) {
    throw new ChatPictureError(
      "Letters must be one or two letters or digits, and colors must be a named pair or two #rrggbb hex values.",
    );
  }
  return { avatarKind: "initials", avatarValue: normalized };
}

const notAnImage = () => new ChatPictureError(PICTURE_IMAGE_INVALID_MESSAGE);

const DATA_URL_PREFIX = /^data:image\/(?:png|jpeg|webp);base64,/;
const BASE64_MAX_CHARS = Math.ceil(AVATAR_UPLOAD_MAX_BYTES / 3) * 4;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The bytes of a person's image. Judged as text first, so nothing too large or malformed is decoded. */
function bytesOfDataUrl(dataUrl: string): Buffer {
  const prefix = DATA_URL_PREFIX.exec(dataUrl)?.[0];
  if (!prefix || dataUrl.length > prefix.length + BASE64_MAX_CHARS || !BASE64.test(dataUrl.slice(prefix.length))) {
    throw notAnImage();
  }
  const decoded = decodeAvatarUploadDataUrl(dataUrl);
  if (!decoded.ok) {
    throw notAnImage();
  }
  return decoded.bytes;
}

/**
 * Checks and re-encodes an image through the shared picture pipeline, then
 * stores the resulting WebP under a random file name.
 */
async function imageOf(read: ImageReader): Promise<Stored> {
  try {
    const webp = await checkAndEncodePictureImage(read);
    return { avatarKind: "image" as const, avatarValue: await writeChatPictureFile(webp) };
  } catch (error) {
    if (error instanceof PictureImageError) {
      throw new ChatPictureError(error.message);
    }
    throw error;
  }
}

function isLiveChat(sessionKey: string): boolean {
  return Boolean(
    getPlayerOneDb()
      .prepare(`SELECT 1 FROM session_index WHERE sessionKey = ? AND ${ACTIVE_SESSION_INDEX_WHERE}`)
      .get(sessionKey),
  );
}

/** Save the choice on a live chat's row, and answer what stood there before; null when there is no such chat. */
function saveChoice(sessionKey: string, next: Stored): Promise<Stored | null> {
  return runPlayerOneDbWrite(() => {
    const db = getPlayerOneDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const before = db
        .prepare(
          `SELECT avatarKind, avatarValue FROM session_index WHERE sessionKey = ? AND ${ACTIVE_SESSION_INDEX_WHERE}`,
        )
        .get(sessionKey) as Stored | undefined;
      if (before) {
        db.prepare("UPDATE session_index SET avatarKind = ?, avatarValue = ? WHERE sessionKey = ?").run(
          next.avatarKind,
          next.avatarValue,
          sessionKey,
        );
      }
      db.exec("COMMIT");
      return before ?? null;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

/**
 * Take the picture off a row that is about to be given to another chat: an
 * import onto the key of one in the Trash. A chat that starts over keeps its
 * picture, so this is asked for by the import and not left to a trigger.
 */
export function dropPictureOfReplacedChat(sessionKey: string, nextSessionId: string): void {
  getPlayerOneDb()
    .prepare(
      `UPDATE session_index SET avatarKind = NULL, avatarValue = NULL
        WHERE sessionKey = ? AND sessionId <> '' AND sessionId <> ?`,
    )
    .run(sessionKey, nextSessionId);
  scheduleChatPictureSweep();
}

function normalizeStoredRow(row: { avatarKind?: string | null; avatarValue?: string | null } | undefined): Stored {
  if (
    (row?.avatarKind === "icon" || row?.avatarKind === "image") &&
    typeof row.avatarValue === "string" &&
    row.avatarValue
  ) {
    return { avatarKind: row.avatarKind, avatarValue: row.avatarValue };
  }
  if (row?.avatarKind === "initials") {
    const value = normalizeInitialsAvatarValue(row.avatarValue);
    if (value) {
      return { avatarKind: "initials", avatarValue: value };
    }
  }
  return { avatarKind: null, avatarValue: null };
}

/** The chat's stored picture columns, or nulls when it wears its letters or does not exist. */
export function readStoredChatPicture(sessionKey: string): StoredChatPicture {
  const row = getPlayerOneDb()
    .prepare("SELECT avatarKind, avatarValue FROM session_index WHERE sessionKey = ?")
    .get(sessionKey) as { avatarKind?: string | null; avatarValue?: string | null } | undefined;
  return normalizeStoredRow(row);
}

function sameStoredPicture(a: Stored, b: Stored): boolean {
  return a.avatarKind === b.avatarKind && a.avatarValue === b.avatarValue;
}

/**
 * Save a restored chat's validated picture onto its row, answering what stood
 * there before and whether the columns changed. When `options.expected` is set,
 * updates only if the row still holds `expected` (so an import undo never
 * overwrites a picture a person set while the import ran). When
 * `options.holdReplaced` is true, holds any replaced image file against
 * sweeping before committing the update and returns its idempotent release
 * callback. Leaves every other column (times included) untouched.
 */
export async function restoreChatPictureOnRow(
  sessionKey: string,
  next: StoredChatPicture,
  options: { emit?: boolean; expected?: StoredChatPicture; holdReplaced?: boolean } = {},
): Promise<{ before: StoredChatPicture; changed: boolean; releaseReplaced?: () => void }> {
  const nextNormalized = normalizeStoredRow(next);
  const result = await runPlayerOneDbWrite(() => {
    const db = getPlayerOneDb();
    db.exec("BEGIN IMMEDIATE");
    let releaseReplaced: (() => void) | undefined;
    try {
      const row = db
        .prepare("SELECT avatarKind, avatarValue FROM session_index WHERE sessionKey = ?")
        .get(sessionKey) as { avatarKind?: string | null; avatarValue?: string | null } | undefined;
      const before = normalizeStoredRow(row);
      const matchesExpected =
        options.expected === undefined || sameStoredPicture(before, normalizeStoredRow(options.expected));
      const changed = Boolean(row) && matchesExpected && !sameStoredPicture(before, nextNormalized);
      if (changed) {
        if (
          options.holdReplaced &&
          before.avatarKind === "image" &&
          before.avatarValue &&
          before.avatarValue !== nextNormalized.avatarValue
        ) {
          releaseReplaced = holdChatPictureFile(before.avatarValue);
        }
        db.prepare("UPDATE session_index SET avatarKind = ?, avatarValue = ? WHERE sessionKey = ?").run(
          nextNormalized.avatarKind,
          nextNormalized.avatarValue,
          sessionKey,
        );
      }
      db.exec("COMMIT");
      return { before, changed, ...(releaseReplaced ? { releaseReplaced } : {}) };
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } finally {
        releaseReplaced?.();
      }
      throw error;
    }
  });
  if (result.changed && options.emit !== false) {
    emitSessionIndexUpdated(sessionKey, { action: "picture" });
  }
  return result;
}

export const noSuchChat = () => new ChatPictureError("There is no such chat.");

const imageNameOf = (stored: Stored | null): string | null =>
  stored?.avatarKind === "image" ? stored.avatarValue : null;

/**
 * Give a chat a picture, or its letters back. Nothing else on the row changes,
 * its times included, so the chat keeps its place in the list. The caller has
 * decided that whoever asks may change this chat.
 */
export async function setChatPicture(sessionKey: string, choice: ChatPictureChoice): Promise<SidebarChatPicture> {
  // Before an image is read or an icon is fetched for nobody; asked again when it is saved.
  if (!isLiveChat(sessionKey)) {
    throw noSuchChat();
  }
  const next: Stored =
    choice.kind === "icon"
      ? await iconOf(choice.value)
      : choice.kind === "image"
        ? await imageOf("read" in choice ? choice.read : async () => bytesOfDataUrl(choice.dataUrl))
        : initialsOf(choice.value);
  const added = imageNameOf(next);
  let before: Stored | null = null;
  try {
    before = await saveChoice(sessionKey, next);
    if (!before) {
      throw noSuchChat();
    }
  } finally {
    if (added) {
      // Saved, it is worn and stays; not saved, it goes.
      settleChatPictureFile(added);
      await removeUnneededChatPictureFile(added).catch(() => undefined);
    }
  }
  const replaced = imageNameOf(before);
  if (replaced) {
    await removeUnneededChatPictureFile(replaced).catch(() => undefined);
  }
  emitSessionIndexUpdated(sessionKey, { action: "picture" });
  return chatPictureFields(next);
}

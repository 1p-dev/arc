import { sniffRasterImageType } from "../agents/avatar-http-image.js";
import { PROJECT_PICTURE_MAX_EDGE } from "../agents/avatar-sizes.js";
import { AVATAR_UPLOAD_MAX_BYTES, decodeAvatarUploadDataUrl } from "../agents/avatar-upload.js";
import { encodeAvatarWebp } from "../branding/transcode.js";
import { ACTIVE_SESSION_INDEX_WHERE } from "../chat-catalog/live-row.js";
import { resolveStateDir } from "../config/paths.js";
import { emitSessionIndexUpdated } from "../infra/domain-events/publishers.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import { configureProjectAvatarStorage, ensureProjectIconAssets } from "../projects/avatars.js";
import { normalizeProjectAvatar } from "../projects/store.js";
import { chatPictureFields, type SidebarChatPicture } from "./chat-picture-fields.js";
import {
  removeUnneededChatPictureFile,
  scheduleChatPictureSweep,
  settleChatPictureFile,
  writeChatPictureFile,
} from "./chat-picture-files.js";

/** Answers an image's bytes, or null when there are more than `maxBytes`. */
export type ImageReader = (maxBytes: number) => Promise<Buffer | null>;

/** What somebody picks. `initials` takes a chosen picture off again. */
export type ChatPictureChoice =
  | { kind: "initials" }
  | { kind: "icon"; value: string }
  /** A person's image: a base64 `data:image/...` address, as the crop dialog makes it. */
  | { kind: "image"; dataUrl: string }
  /** An agent's image: the file it named. */
  | { kind: "image"; read: ImageReader };

/** A refusal in words for the person or the agent who asked. */
export class ChatPictureError extends Error {}

type Stored = { avatarKind: "icon" | "image" | null; avatarValue: string | null };

/** An icon by the project's rule: one of Arc's own, or one from its icon sets that this instance could fetch. */
async function iconOf(value: string): Promise<Stored> {
  let name: string;
  try {
    const icon = normalizeProjectAvatar({ kind: "icon", value });
    name = icon.kind === "icon" ? icon.value : "";
  } catch {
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

/** The types an image may have, by its bytes: never by a file's name, nor by what a data address says of itself. */
const IMAGE_TYPES: ReadonlySet<string | undefined> = new Set(["image/png", "image/jpeg", "image/webp"]);

const notAnImage = () => new ChatPictureError("The picture must be a PNG, JPEG or WebP image of at most 2 MB.");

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

/** Images are converted one after another, and only so many may wait: each holds its bytes until its turn. */
const conversions = new KeyedAsyncQueue();
const CONVERSIONS_MAX = 8;
let conversionsHeld = 0;

/**
 * THE ONE CHECK of an image, a person's or an agent's: its size, its type, and
 * its pixels, which the encoder asks of the header before it decodes anything.
 * What is kept is always written again, as a small WebP without metadata.
 */
async function imageOf(read: ImageReader): Promise<Stored> {
  if (conversionsHeld >= CONVERSIONS_MAX) {
    throw new ChatPictureError("Too many pictures are being set at once. Try again in a moment.");
  }
  conversionsHeld += 1;
  try {
    const bytes = await read(AVATAR_UPLOAD_MAX_BYTES);
    if (!bytes || bytes.length > AVATAR_UPLOAD_MAX_BYTES || !IMAGE_TYPES.has(sniffRasterImageType(bytes))) {
      throw notAnImage();
    }
    return await conversions.enqueue("image", async () => {
      const webp = await encodeAvatarWebp(bytes, PROJECT_PICTURE_MAX_EDGE).catch(() => {
        throw notAnImage();
      });
      return { avatarKind: "image" as const, avatarValue: await writeChatPictureFile(webp) };
    });
  } finally {
    conversionsHeld -= 1;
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
        : { avatarKind: null, avatarValue: null };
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

import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { AVATAR_OPEN_FLAGS } from "../agents/avatar-cache.js";
import { sniffRasterImageType } from "../agents/avatar-http-image.js";
import { ACTIVE_SESSION_INDEX_WHERE } from "../chat-catalog/live-row.js";
import { resolveStateDir } from "../config/paths.js";
import { writeFileAtomic } from "../infra/atomic-write.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * The image files of chats' pictures, `<state>/chat-pictures/<name>.webp`.
 *
 * They are served without sign-in, as every `<img>` under `/__avatars__` is, so
 * the name is the only thing that keeps one private: random, never made from
 * the chat's key, and told only to those who are given the chat's row. A new
 * image gets a new name.
 */

const DIRNAME = "chat-pictures";
const NAME_PATTERN = /^[0-9a-f]{48}$/;
/** Far above what an image of this size takes; a larger file was not written here. */
const SERVED_MAX_BYTES = 512 * 1024;
const SWEEP_DELAY_MS = 5_000;

function directory(): string {
  return path.join(resolveStateDir(process.env), DIRNAME);
}

function fileOf(name: string): string {
  if (!NAME_PATTERN.test(name)) {
    throw new Error("invalid_chat_picture_name");
  }
  return path.join(directory(), `${name}.webp`);
}

type ChatPictureFilesState = {
  /** Images written and not yet saved on their chat's row. */
  unsaved: Set<string>;
  /** Refcounted names held against sweeping while an import commit/rollback is pending. */
  held: Map<string, number>;
  sweepTimer: ReturnType<typeof setTimeout> | undefined;
  sweeping: Promise<void>;
};

const CHAT_PICTURE_FILES_SLOT = Symbol.for("player-one.sidebar.chat-picture-files");

/** Shared across module graphs so a core sweep sees files written or held in the plugin graph. */
const state = resolveGlobalSingleton<ChatPictureFilesState>(CHAT_PICTURE_FILES_SLOT, () => ({
  unsaved: new Set<string>(),
  held: new Map<string, number>(),
  sweepTimer: undefined,
  sweeping: Promise.resolve(),
}));

function isWorn(name: string, condition = ""): boolean {
  return Boolean(
    getPlayerOneDb()
      .prepare(`SELECT 1 FROM session_index WHERE avatarKind = 'image' AND avatarValue = ? ${condition} LIMIT 1`)
      .get(name),
  );
}

/** Is the file still needed: held against sweeping, or worn by a chat (one in the Trash included). */
function isNeeded(name: string): boolean {
  return state.unsaved.has(name) || state.held.has(name) || isWorn(name);
}

/**
 * Keep an image file from being swept until the returned release callback runs.
 * Refcounted so overlapping holds do not release each other early; the returned
 * callback is idempotent.
 */
export function holdChatPictureFile(name: string): () => void {
  if (!NAME_PATTERN.test(name)) {
    return () => {};
  }
  state.held.set(name, (state.held.get(name) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const remaining = (state.held.get(name) ?? 0) - 1;
    if (remaining > 0) {
      state.held.set(name, remaining);
    } else {
      state.held.delete(name);
    }
  };
}

/**
 * Keep an image that was already checked and re-encoded, and answer its new
 * name. It is safe from the sweep until `settleChatPictureFile`.
 */
export async function writeChatPictureFile(webp: Buffer): Promise<string> {
  const name = randomBytes(24).toString("hex");
  state.unsaved.add(name);
  try {
    await writeFileAtomic(fileOf(name), webp);
    return name;
  } catch (error) {
    state.unsaved.delete(name);
    throw error;
  }
}

/** The name was saved on its chat's row, or never will be: from here on the rows say whether the file is needed. */
export function settleChatPictureFile(name: string): void {
  state.unsaved.delete(name);
}

export async function removeUnneededChatPictureFile(name: string): Promise<void> {
  if (!isNeeded(name)) {
    await fs.rm(fileOf(name), { force: true });
  }
}

/** The image a live chat wears, or null: for any other name, and for a file that is not the small WebP written here. */
export async function readChatPictureFile(name: string): Promise<Buffer | null> {
  if (!NAME_PATTERN.test(name) || !isWorn(name, `AND ${ACTIVE_SESSION_INDEX_WHERE}`)) {
    return null;
  }
  try {
    const handle = await fs.open(fileOf(name), AVATAR_OPEN_FLAGS);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > SERVED_MAX_BYTES) {
        return null;
      }
      const bytes = await handle.readFile();
      return sniffRasterImageType(bytes) === "image/webp" ? bytes : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** Remove every file no chat needs: images of chats deleted for good, and what a crash left behind. */
export async function sweepChatPictureFiles(): Promise<void> {
  const files = await fs.readdir(directory()).catch(() => [] as string[]);
  for (const file of files) {
    // A half-written file starts with its image's name too.
    if (!isNeeded(file.split(".", 1)[0])) {
      await fs.rm(path.join(directory(), file), { force: true }).catch(() => undefined);
    }
  }
}

/**
 * Sweep shortly. Called at start and wherever chats are deleted for good, after
 * their rows are gone; many calls close together make one sweep, and two never
 * run at once. It reads the folder of chosen images, never the chats.
 */
export function scheduleChatPictureSweep(delayMs = SWEEP_DELAY_MS): void {
  if (state.sweepTimer) {
    return;
  }
  state.sweepTimer = setTimeout(() => {
    state.sweepTimer = undefined;
    state.sweeping = state.sweeping.then(sweepChatPictureFiles).catch(() => undefined);
  }, delayMs);
  state.sweepTimer.unref?.();
}

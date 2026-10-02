import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { compressMaster } from "../branding/transcode.js";

const AGENT_AVATAR_MAX_EDGE = 250;
const AGENT_AVATAR_CACHE_LIMIT = 256;

/** Read-only and non-blocking: a named pipe opens at once instead of waiting for a writer. */
export const AVATAR_OPEN_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NONBLOCK;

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
 * Lazily returns a bounded PNG derivative for an agent avatar. The source file
 * remains untouched, so existing avatars are upgraded by their normal URL load
 * without a migration or re-upload. A source change (its file, mtime or size)
 * creates a fresh cache entry; concurrent requests share the same transform.
 *
 * Only the derivative is ever returned. A source the decoder cannot read is no
 * avatar and throws: the avatar routes answer without sign-in, so a file's own
 * bytes are never sent, whatever its name says it is.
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
        return { data: await compressMaster(bytes, AGENT_AVATAR_MAX_EDGE), contentType: "image/png", ...stamp };
      } catch (error) {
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

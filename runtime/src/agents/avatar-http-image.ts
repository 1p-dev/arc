import * as fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { compressMaster } from "../branding/transcode.js";

const AGENT_AVATAR_MAX_EDGE = 250;
const AGENT_AVATAR_CACHE_LIMIT = 256;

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
  const handle = typeof source === "string" ? await fs.open(source, "r") : source;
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
    const imagePromise = (async () => ({
      data: await compressMaster(await handle.readFile(), AGENT_AVATAR_MAX_EDGE),
      contentType: "image/png",
      ...stamp,
    }))();
    try {
      return await rememberAvatar(cacheKey, imagePromise);
    } catch (error) {
      resizedAvatarCache.delete(cacheKey);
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

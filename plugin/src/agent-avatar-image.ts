import * as fs from "node:fs/promises";
import * as nodePath from "node:path";

import { compressMaster } from "easy/plugin-sdk/easy-branding";

const AGENT_AVATAR_MAX_EDGE = 250;
const AGENT_AVATAR_CACHE_LIMIT = 256;

export type AgentAvatarHttpImage = {
  data: Buffer;
  contentType: string;
};

const resizedAvatarCache = new Map<string, Promise<AgentAvatarHttpImage>>();

function contentTypeForAvatarPath(filePath: string): string {
  const ext = nodePath.extname(filePath).toLowerCase();
  if (ext === ".webp") return "image/webp";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".svg") return "image/svg+xml";
  return "application/octet-stream";
}

function rememberAvatar(
  cacheKey: string,
  imagePromise: Promise<AgentAvatarHttpImage>,
): Promise<AgentAvatarHttpImage> {
  resizedAvatarCache.set(cacheKey, imagePromise);
  while (resizedAvatarCache.size > AGENT_AVATAR_CACHE_LIMIT) {
    const oldestKey = resizedAvatarCache.keys().next().value;
    if (typeof oldestKey !== "string") break;
    resizedAvatarCache.delete(oldestKey);
  }
  return imagePromise;
}

/**
 * Lazily returns a bounded PNG derivative for an agent avatar. The source file
 * remains untouched, so existing avatars are upgraded by their normal URL load
 * without a migration or re-upload. A source mtime/size change creates a fresh
 * cache entry; concurrent requests share the same transform.
 */
export async function loadAgentAvatarHttpImage(filePath: string): Promise<AgentAvatarHttpImage> {
  const stat = await fs.stat(filePath);
  const cacheKey = `${filePath}\0${stat.mtimeMs}\0${stat.size}`;
  const cached = resizedAvatarCache.get(cacheKey);
  if (cached) {
    return await cached;
  }

  const imagePromise = (async () => {
    const source = await fs.readFile(filePath);
    try {
      return {
        data: await compressMaster(source, AGENT_AVATAR_MAX_EDGE),
        contentType: "image/png",
      };
    } catch {
      // A malformed or unsupported legacy image should keep rendering exactly
      // as it did before this optimisation rather than turning into a 500.
      return { data: source, contentType: contentTypeForAvatarPath(filePath) };
    }
  })();

  try {
    return await rememberAvatar(cacheKey, imagePromise);
  } catch (error) {
    resizedAvatarCache.delete(cacheKey);
    throw error;
  }
}

export function clearAgentAvatarImageCacheForTests(): void {
  resizedAvatarCache.clear();
}

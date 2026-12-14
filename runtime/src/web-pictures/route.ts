/**
 * Serving a kept web picture back to the browser.
 *
 *   GET /__avatars__/web/<key>/<name>.<ext>
 *
 * ON THE EXISTING AVATAR ROUTE, as the A2A shared pictures are
 * (`a2a/profile/avatar-route.ts`): every deployment's proxy already sends
 * `/__avatars__` to the gateway (a reverse proxy such as Traefik enumerates prefixes; a new one
 * would answer the UI's HTML), the prefix reads without sign-in so an `<img>`
 * loads it, and a two-segment path never meets the one-segment agent-id shape.
 *
 * WHAT IT WILL SERVE. Only a file the store wrote: a key of 32 hex characters
 * and one of the four raster extensions, in the one folder, a regular file and
 * not a link. The name between them is decoration and is only checked for its
 * shape. The type is the extension the store chose from the bytes' own magic
 * numbers, declared with `nosniff`, and the response carries a sandboxing
 * policy, so the bytes a stranger's server sent are a picture to the browser
 * and nothing else, even opened on their own.
 */

import { constants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  resolveWebPicturesDir,
  WEB_PICTURE_EXTS,
  WEB_PICTURE_KEY_PATTERN,
  WEB_PICTURE_LIFETIME_MS,
  WEB_PICTURE_NAME_MAX_CHARS,
  WEB_PICTURE_NAME_PATTERN,
  WEB_PICTURE_RENEW_AFTER_MS,
  WEB_PICTURE_TYPES,
  WEB_PICTURE_URL_PREFIX,
  type WebPictureExt,
  webPictureFileName,
} from "./files.js";

/** The key and extension on this path, or null when the path is not this route's (or not well formed). */
export function parseWebPicturePath(rawUrl: string | undefined): { key: string; ext: WebPictureExt } | null {
  const pathname = (rawUrl ?? "").split("?")[0] ?? "";
  // path-comparison-allow: a URL route prefix on a request path, not a filesystem path; nothing here is resolved against a tree
  if (!pathname.startsWith(`${WEB_PICTURE_URL_PREFIX}/`)) {
    return null;
  }
  const parts = pathname.slice(WEB_PICTURE_URL_PREFIX.length + 1).split("/");
  if (parts.length !== 2) {
    return null;
  }
  const [key, file] = parts as [string, string];
  const dot = file.lastIndexOf(".");
  const name = dot > 0 ? file.slice(0, dot) : "";
  const ext = dot > 0 ? file.slice(dot + 1) : "";
  if (
    !WEB_PICTURE_KEY_PATTERN.test(key) ||
    name.length > WEB_PICTURE_NAME_MAX_CHARS ||
    !WEB_PICTURE_NAME_PATTERN.test(name) ||
    !(WEB_PICTURE_EXTS as readonly string[]).includes(ext)
  ) {
    return null;
  }
  return { key, ext: ext as WebPictureExt };
}

function notFound(res: ServerResponse): true {
  res.writeHead(404, { "Content-Type": "text/plain", "X-Content-Type-Options": "nosniff" });
  res.end("picture not found");
  return true;
}

/**
 * Answer a request for a kept web picture. True when this route owned the
 * path (anything below `/__avatars__/web/`), whatever the answer.
 *
 * Reached from `createAgentAvatarHttpHandler` before it parses the agent-id
 * shape, the same way the project and A2A pictures are.
 */
export async function handleWebPictureRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: { dir?: () => string; now?: () => number } = {},
): Promise<boolean> {
  const pathname = (req.url ?? "").split("?")[0] ?? "";
  // `/__avatars__/web` alone (or with a trailing slash) is the face of an
  // agent named "web", which the agent-id shape answers.
  // path-comparison-allow: a URL route prefix on a request path, not a filesystem path
  if (!pathname.startsWith(`${WEB_PICTURE_URL_PREFIX}/`) || pathname.length === WEB_PICTURE_URL_PREFIX.length + 1) {
    return false;
  }
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET, HEAD" });
    res.end("method not allowed");
    return true;
  }
  const parsed = parseWebPicturePath(req.url);
  if (!parsed) {
    return notFound(res);
  }
  const dir = (deps.dir ?? resolveWebPicturesDir)();
  const file = path.join(dir, webPictureFileName(parsed.key, parsed.ext));
  let handle: FileHandle;
  try {
    // No link is followed: the store only ever writes regular files here.
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return notFound(res);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return notFound(res);
    }
    // A picture lives a week from its last use; one a card still shows is
    // renewed when it is served, at most daily.
    const now = (deps.now ?? Date.now)();
    if (now - stat.mtimeMs > WEB_PICTURE_LIFETIME_MS) {
      return notFound(res);
    }
    if (now - stat.mtimeMs > WEB_PICTURE_RENEW_AFTER_MS) {
      await handle.utimes(now / 1000, now / 1000).catch(() => undefined);
    }
    const etag = `"${parsed.key}-${stat.size.toString(36)}"`;
    const headers = {
      "Content-Type": WEB_PICTURE_TYPES[parsed.ext],
      "X-Content-Type-Options": "nosniff",
      // A picture opened on its own runs nothing and loads nothing.
      "Content-Security-Policy": "default-src 'none'; sandbox",
      // A day, then a revalidation the ETag answers: a picture a card still
      // shows is asked for again, which renews its lifetime.
      "Cache-Control": "public, max-age=86400",
      // Loadable from another origin: the UI in development, a channel's preview.
      "Cross-Origin-Resource-Policy": "cross-origin",
      ETag: etag,
    };
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    if (method === "HEAD") {
      res.writeHead(200, { ...headers, "Content-Length": stat.size });
      res.end();
      return true;
    }
    const bytes = await handle.readFile();
    res.writeHead(200, { ...headers, "Content-Length": bytes.length });
    res.end(bytes);
    return true;
  } catch {
    return notFound(res);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

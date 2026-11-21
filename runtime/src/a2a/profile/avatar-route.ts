/**
 * Serving the imported picture back to this instance's own browser.
 *
 *   GET /__avatars__/shared/<key>[?v=<stamp>]
 *
 * ON THE EXISTING AVATAR ROUTE, not a new one, and that is the point. The UI
 * already knows how to turn a leading-slash path into a request at the gateway
 * (`ui/src/lib/agentAvatar.ts`), `projects/avatars.ts` already established that
 * `/__avatars__/<namespace>/<id>` is how a second kind of avatar joins, and
 * `agents/avatar-cache.ts` already owns the cache contract every avatar in this
 * product is served under. A second image pipeline for A2A would have been a
 * second set of all three.
 *
 * WHAT IT WILL NOT SERVE. Anything that is not one of the three raster types
 * the importer sniffed and stored (`avatar-store.ts`), and anything outside the
 * one directory. The content type comes from the file's own extension, which
 * was set from the sniff rather than from the peer's header, so this route
 * cannot be talked into declaring a stranger's bytes as something they are not.
 *
 * AUTHENTICATION, honestly: this route is registered with the rest of
 * `/__avatars__`, which is how every agent's face is served, and it is no more
 * and no less protected than those. What it discloses is a picture an operator
 * on this instance imported deliberately; there is nothing on it that is not
 * already on the agent roster of the person looking.
 */

import fsp, { type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AVATAR_NOSNIFF_HEADERS,
  AVATAR_OPEN_FLAGS,
  AVATAR_VERSION_PARAM,
  isAvatarNotModified,
  resolveAvatarCacheHeaders,
} from "../../agents/avatar-cache.js";
import { loadAgentAvatarHttpImage, sniffRasterImageType } from "../../agents/avatar-http-image.js";
import {
  A2A_SHARED_AVATAR_TYPES,
  A2A_SHARED_AVATAR_URL_PREFIX,
  type A2aSharedAvatarFile,
  findA2aSharedAvatar,
} from "./avatar-store.js";

/** The key on this path, or null when the path is not this route's. */
export function parseA2aSharedAvatarPath(rawUrl: string | undefined): string | null {
  const path = (rawUrl ?? "").split("?")[0] ?? "";
  // path-comparison-allow: a URL route prefix on a request path, not a filesystem path; nothing here is resolved against a tree
  if (!path.startsWith(`${A2A_SHARED_AVATAR_URL_PREFIX}/`)) {
    return null;
  }
  const rest = path.slice(A2A_SHARED_AVATAR_URL_PREFIX.length + 1).replace(/\/+$/, "");
  if (!rest || rest.includes("/")) {
    return null;
  }
  try {
    return decodeURIComponent(rest) || null;
  } catch {
    return null;
  }
}

/**
 * Answer a request for an imported picture. True when this route owned it.
 *
 * Reached from `createAgentAvatarHttpHandler` before it parses the agent-id
 * shape, the same way the project avatars are.
 */
export async function handleA2aSharedAvatarRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const key = parseA2aSharedAvatarPath(req.url);
  if (!key) {
    return false;
  }
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain" });
    res.end("method not allowed");
    return true;
  }
  await serveA2aSharedAvatar(req, res, findA2aSharedAvatar(key));
  return true;
}

/**
 * The most a kept picture can be and still be sent: the full-size WebP the
 * Agents page draws is a few hundred kilobytes, and a peer's copy is capped far
 * below this on the way in. It bounds the read, not the picture.
 */
const KEPT_PICTURE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The kept file's bytes and the type THEY name, or null when there is no
 * picture to send. The file is opened once and never through a link, must be a
 * plain file within the cap, and must begin as PNG, JPEG or WebP: whatever else
 * sits under the name (text, an SVG, a document, a link's target) is not sent,
 * since this answers without sign-in and from this instance's own origin. The
 * type sent is the sniffed one, never the extension's.
 */
async function readKeptPicture(filePath: string): Promise<{ bytes: Buffer; contentType: string } | null> {
  let handle: FileHandle | undefined;
  try {
    handle = await fsp.open(filePath, AVATAR_OPEN_FLAGS);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > KEPT_PICTURE_MAX_BYTES) {
      return null;
    }
    const bytes = await handle.readFile();
    const sniffed = sniffRasterImageType(bytes);
    const kept = A2A_SHARED_AVATAR_TYPES.find((type) => type.contentType === sniffed);
    return kept ? { bytes, contentType: kept.contentType } : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Answer with a picture from the shared store, or 404 when there is none:
 * this route's, and the agent avatar route's (`/__avatars__/<agentId>`), which
 * serves the file under the agent card's own key.
 *
 * `outside` is the agent route's: the answer for a peer and for another
 * service that fetches an agent's face itself (Slack's `icon_url`), which gets
 * the 250 px PNG derivative of the kept picture (`agents/avatar-http-image.ts`)
 * and not the kept file, which is the full-size WebP the Agents page draws
 * (`agents/avatar-sizes.ts`). A peer fetches under a 512 KB cap and Slack takes
 * a PNG, and both were always sent one. The validators are the kept file's
 * either way, since the derivative follows it.
 */
export async function serveA2aSharedAvatar(
  req: IncomingMessage,
  res: ServerResponse,
  found: A2aSharedAvatarFile | null,
  options: { outside?: boolean } = {},
): Promise<void> {
  if (!found) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("avatar not found");
    return;
  }
  const method = (req.method ?? "GET").toUpperCase();
  const url = new URL(req.url ?? "/", "http://localhost");
  const cacheHeaders = resolveAvatarCacheHeaders({
    requestedVersion: url.searchParams.get(AVATAR_VERSION_PARAM),
    modifiedMs: found.modifiedMs,
    size: found.size,
  });
  if (isAvatarNotModified({ headers: req.headers, etag: cacheHeaders.ETag, modifiedMs: found.modifiedMs })) {
    res.writeHead(304, cacheHeaders);
    res.end();
    return;
  }
  let bytes: Buffer;
  let contentType = found.contentType;
  try {
    if (options.outside) {
      const image = await loadAgentAvatarHttpImage(found.filePath);
      // The derivative is a PNG, or, for a picture the decoder cannot read, the
      // file's own bytes under the type its magic bytes name (never SVG). Only
      // the three types the store keeps are sent, as the share route sends.
      if (!A2A_SHARED_AVATAR_TYPES.some((type) => type.contentType === image.contentType)) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("avatar not found");
        return;
      }
      bytes = image.data;
      contentType = image.contentType;
    } else {
      const kept = await readKeptPicture(found.filePath);
      if (!kept) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("avatar not found");
        return;
      }
      bytes = kept.bytes;
      contentType = kept.contentType;
    }
  } catch {
    // Removed between the stat and the read, which is a refresh landing under a
    // request rather than a fault.
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("avatar not found");
    return;
  }
  res.writeHead(200, {
    // From the extension the SNIFF chose, never from anything a peer declared.
    "Content-Type": contentType,
    "Content-Length": bytes.length,
    // These are the first bytes under `/__avatars__` that a STRANGER supplied,
    // served from this instance's own origin under a type decided from eight
    // magic bytes. `nosniff` is what makes that declaration binding on the
    // browser rather than a suggestion it may overrule.
    ...AVATAR_NOSNIFF_HEADERS,
    ...cacheHeaders,
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  res.end(bytes);
}

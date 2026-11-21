/**
 * The content type a hosted file is served with, by its extension: one table for hosting's mounts
 * (`host-site.ts`) and Arc apps (`apps/app-serve.ts`), so a type fixed for one is fixed for both. Anything not
 * listed is `application/octet-stream`, and every response carries `nosniff`, so an unknown file never runs as a page.
 *
 * A leaf, so the apps file route takes on none of hosting's imports.
 */

import path from "node:path";

const MIME_BY_EXTENSION: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".wasm": "application/wasm",
};

export function guessSiteFileMime(filename: string): string {
  return MIME_BY_EXTENSION[path.extname(filename).toLowerCase()] || "application/octet-stream";
}

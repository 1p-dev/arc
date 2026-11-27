import type fs from "node:fs";
import type { IncomingMessage } from "node:http";

/**
 * How the gateway caches and encodes the dashboard bundle's files, where it
 * serves them itself (bare-metal hosts such as mai; k8s tenants and host.example.com put
 * nginx in front, which does the same from `ui/nginx/default.conf`).
 *
 * Until #845 every file went out `Cache-Control: no-cache` with no validator
 * and no compression, so each page load downloaded about 4 MB of JS and CSS in
 * full: about 0.2 s on a LAN, about 4 s on a 4G phone.
 */

/**
 * Vite's content-hashed output, `assets/<name>-<hash>.<ext>`: the hash is
 * eight base64url characters and may itself hold `-` or `_`
 * (`plyr-icons-Bk-OlDKi.svg`). A new build never reuses such a name for new
 * content, so only these files may be cached for a year without asking again.
 */
const CONTENT_HASHED_ASSET = /^assets\/[^/]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/;

export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
/** Everything else (index.html, sw.js, the manifest, icons) is revalidated on every use. */
export const REVALIDATE_CACHE_CONTROL = "no-cache";

export function isContentHashedAsset(relPath: string): boolean {
  return CONTENT_HASHED_ASSET.test(relPath);
}

export function cacheControlFor(relPath: string): string {
  return isContentHashedAsset(relPath) ? IMMUTABLE_CACHE_CONTROL : REVALIDATE_CACHE_CONTROL;
}

/**
 * Extensions the UI build writes `.br` and `.gz` siblings for
 * (`PRECOMPRESS_INCLUDE` in `ui/vite.config.ts`). A response for one of these
 * varies by Accept-Encoding even when no sibling exists, since a cache must not
 * hand a stored brotli body to a client that cannot decode it.
 */
const PRECOMPRESSED_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".css",
  ".html",
  ".svg",
  ".json",
  ".wasm",
  ".txt",
  ".xml",
  ".map",
]);

export function isPrecompressedExtension(ext: string): boolean {
  return PRECOMPRESSED_EXTENSIONS.has(ext.toLowerCase());
}

export type StaticContentEncoding = "br" | "gzip";

/** The sibling file that holds each encoding. */
export const ENCODING_FILE_SUFFIX: Record<StaticContentEncoding, string> = { br: ".br", gzip: ".gz" };

/** Server preference: brotli is about 20 per cent smaller than gzip on the JS bundle. */
const ENCODING_PREFERENCE: readonly StaticContentEncoding[] = ["br", "gzip"];

/**
 * The pre-compressed encodings a request accepts, best first. An encoding is
 * accepted when it is listed with a non-zero q, or when `*` is listed with a
 * non-zero q and the encoding itself is not listed. No header means identity
 * only.
 */
export function acceptedEncodings(header: string | string[] | undefined): StaticContentEncoding[] {
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (!raw) {
    return [];
  }
  const weights = new Map<string, number>();
  for (const part of raw.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) {
      continue;
    }
    let q = 1;
    for (const param of params) {
      const [key, value] = param.trim().split("=");
      if (key === "q") {
        const parsed = Number(value);
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    weights.set(name, q);
  }
  const wildcard = weights.get("*");
  return ENCODING_PREFERENCE.filter((encoding) => {
    const q = weights.has(encoding) ? weights.get(encoding) : wildcard;
    return q !== undefined && q > 0;
  });
}

/**
 * A validator in nginx's shape (modification time and size, in hex), with the
 * encoding appended so each representation of one file has its own tag.
 * `variant` names any other way the bytes sent differ from the file's: index.html
 * pointed at a UI asset origin (control-ui-asset-origin.ts) is another document
 * under another CSP, and a cached copy of one must never be revalidated as the other.
 */
export function entityTagFor(
  stat: Pick<fs.Stats, "mtimeMs" | "size">,
  encoding?: StaticContentEncoding,
  variant?: string,
): string {
  const mtime = Math.floor(stat.mtimeMs).toString(16);
  const size = stat.size.toString(16);
  return `"${mtime}-${size}${encoding ? `-${encoding}` : ""}${variant ? `-${variant}` : ""}"`;
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers?.[name];
  return Array.isArray(value) ? value.join(",") : value;
}

/**
 * Whether a conditional GET or HEAD may be answered 304. If-None-Match wins
 * when present (weak comparison, as RFC 9110 prescribes for GET); otherwise
 * If-Modified-Since is compared at the one-second precision of an HTTP date.
 */
export function isNotModified(req: IncomingMessage, validators: { etag: string; mtimeMs: number }): boolean {
  const ifNoneMatch = headerValue(req, "if-none-match");
  if (ifNoneMatch !== undefined) {
    const wanted = validators.etag.replace(/^W\//, "");
    return ifNoneMatch.split(",").some((tag) => {
      const trimmed = tag.trim();
      return trimmed === "*" || trimmed.replace(/^W\//, "") === wanted;
    });
  }
  const ifModifiedSince = headerValue(req, "if-modified-since");
  if (ifModifiedSince === undefined) {
    return false;
  }
  const since = Date.parse(ifModifiedSince);
  if (!Number.isFinite(since)) {
    return false;
  }
  return Math.floor(validators.mtimeMs / 1000) <= Math.floor(since / 1000);
}

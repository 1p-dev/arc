/**
 * The fetched-picture store: every picture `web_search` and `web_fetch` hand
 * the agent is one a card can draw (lane web-pictures, planning/ui-cards).
 *
 * Brave's thumbnails on imgs.search.brave.com answer 403 to the browser, and a
 * page's own picture is whatever its metadata says, so an agent that put the
 * address a tool gave it on a card often drew nothing. The runtime now fetches
 * each picture once itself (server side, as a browser asks for it: a desktop
 * user agent, an image Accept, the page as the referrer), keeps the bytes when
 * they are a JPEG, PNG, GIF or WebP within the size cap, and hands the agent
 * this instance's own address for them instead. A picture that cannot be
 * fetched is left out of the tool result rather than handed on dead.
 *
 * WHY A PUBLIC ROUTE, NOT A SIGNED ONE. The address goes into the tool result
 * and from there into the card the agent builds, and both are stored: the
 * transcript and the card row keep it for as long as the chat lives, and a
 * signed URL is never stored (seam S10). The bytes are public web content the
 * agent's own tools fetched, so the route reads without sign-in, under the
 * avatar prefix the agents' faces already use; what keeps it from saying what
 * this instance looked at is the name: a keyed hash of the source address
 * (a secret that never leaves the folder), so nobody holding a URL can test
 * whether it was fetched here.
 */

import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fetchWithWebToolsNetworkGuard } from "../agents/tools/web-guarded-fetch.js";
import { WEB_TOOLS_BROWSER_USER_AGENT } from "../agents/tools/web-shared.js";
import type { LookupFn } from "../infra/net/ssrf.js";
import { logDebug } from "../logger.js";
import { readResponseWithLimit } from "../media/read-response-with-limit.js";
import { checkMediaSource, defaultCardMediaDeps } from "../ui-cards/media.js";
import {
  resolveWebPicturesDir,
  WEB_PICTURE_EXTS,
  WEB_PICTURE_NAME_MAX_CHARS,
  type WebPictureExt,
  webPictureFileName,
  webPicturePath,
} from "./files.js";
import { type PictureInfo, readPictureInfo, shortSide } from "./image-info.js";

export const WEB_PICTURE_LIMITS = Object.freeze({
  /** The most bytes one picture may have. */
  maxBytes: 2 * 1024 * 1024,
  /** One picture's whole fetch, redirects and body included. */
  timeoutMs: 5_000,
  maxRedirects: 3,
  /** How long a picture that would not fetch is not asked for again. */
  failureMemoryMs: 30 * 60 * 1000,
  /** Pictures fetched at once for one search. */
  concurrency: 6,
});

/** What the picture is to the result that names it. */
export type WebPictureRole = "thumbnail" | "logo" | "preview";

/** One fetched picture before it is kept. */
export type FetchedPicture = { bytes: Buffer; contentType: string | null };

/**
 * The transport: one picture's bytes, or a throw. It refuses an answer that is
 * not a 200, says it is not an image (or is an SVG), or is larger than
 * `maxBytes`, before or while reading it.
 */
export type PictureFetcher = (
  url: string,
  opts: { headers: Record<string, string>; timeoutMs: number; maxBytes: number; maxRedirects: number },
) => Promise<FetchedPicture>;

export class WebPictureFetchError extends Error {
  constructor(
    readonly reason: "status" | "type" | "size",
    message: string,
  ) {
    super(message);
    this.name = "WebPictureFetchError";
  }
}

/** Does a `content-type` say a picture the store could keep: an image, never an SVG? */
export function isPictureContentType(value: string | null | undefined): boolean {
  const type = (value ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return type.startsWith("image/") && !type.includes("svg");
}

/**
 * The transport through the web tools' network guard in strict mode, the one
 * `web_fetch` uses: every hop's name resolved and pinned, a private, loopback
 * or link-local address refused, at most `maxRedirects` redirects. The seams
 * are for tests, which point the guard at a local server.
 */
export function createGuardedPictureFetcher(
  seams: { fetchImpl?: typeof fetch; lookupFn?: LookupFn; pinDns?: boolean } = {},
): PictureFetcher {
  return async (url, opts) => {
    const { response, release } = await fetchWithWebToolsNetworkGuard({
      url,
      maxRedirects: opts.maxRedirects,
      timeoutMs: opts.timeoutMs,
      init: { headers: opts.headers },
      auditContext: "web-picture",
      ...seams,
    });
    let read = false;
    try {
      if (response.status !== 200) {
        throw new WebPictureFetchError("status", `answered ${response.status}`);
      }
      const contentType = response.headers.get("content-type");
      if (!isPictureContentType(contentType)) {
        throw new WebPictureFetchError("type", `answered ${contentType ?? "no content type"}`);
      }
      const declared = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > opts.maxBytes) {
        throw new WebPictureFetchError("size", `declared ${declared} bytes`);
      }
      read = true;
      const bytes = await readResponseWithLimit(response, opts.maxBytes, {
        onOverflow: ({ size }) => new WebPictureFetchError("size", `sent more than ${opts.maxBytes} bytes (${size})`),
      });
      return { bytes, contentType };
    } finally {
      if (!read) {
        await response.body?.cancel().catch(() => undefined);
      }
      await release();
    }
  };
}

/** The store's collaborators; tests inject them, the tools use the defaults. */
export type WebPicturesDeps = {
  /** The instance's public address (`EASY_GATEWAY_PUBLIC_URL`, else `EASY_PUBLIC_URL`, as the card reads use). */
  origin: () => string | null;
  /** The folder the pictures live in. */
  dir: () => string;
  fetchPicture: PictureFetcher;
  now: () => number;
};

const defaultDeps: WebPicturesDeps = {
  origin: () => defaultCardMediaDeps.origin(),
  dir: resolveWebPicturesDir,
  fetchPicture: createGuardedPictureFetcher(),
  now: () => Date.now(),
};

export type KeepOptions = {
  role: WebPictureRole;
  /** The page the picture was found on, sent as the referrer as a browser would. */
  referer?: string;
  userAgent?: string;
  /** Refuse a picture shorter than this on its short side (a preview is never an icon). */
  minShortSide?: number;
};

export type WebPictures = {
  /**
   * Whether the store can hand out addresses: the instance has a public https
   * origin a card accepts. Without one (local development, a box with no
   * public address) the tools hand pictures on as they did before.
   */
  active: () => boolean;
  /** This instance's address for one picture, fetched and kept, or null when it was not. */
  keep: (source: string, opts: KeepOptions) => Promise<{ src: string } | null>;
};

type Stored = { ext: WebPictureExt; file: string; info?: PictureInfo };

// Per process, per folder: the hashing key, the fetches under way, the failures remembered.
const folderKeys = new Map<string, Promise<Buffer>>();
const inFlight = new Map<string, Promise<Stored | null>>();
const failures = new Map<string, number>();
const MAX_REMEMBERED_FAILURES = 2_000;

const SECRET_FILE = ".key";

async function readFolderKey(dir: string): Promise<Buffer> {
  const file = path.join(dir, SECRET_FILE);
  try {
    const text = (await fs.readFile(file, "utf8")).trim();
    if (/^[0-9a-f]{64}$/.test(text)) {
      return Buffer.from(text, "hex");
    }
  } catch {
    // Not made yet.
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const fresh = randomBytes(32).toString("hex");
  try {
    await fs.writeFile(file, fresh, { mode: 0o600, flag: "wx" });
    return Buffer.from(fresh, "hex");
  } catch {
    // Another caller made it first, or a damaged one stands: read what is there, else replace it.
    const text = (await fs.readFile(file, "utf8").catch(() => "")).trim();
    if (/^[0-9a-f]{64}$/.test(text)) {
      return Buffer.from(text, "hex");
    }
    await fs.writeFile(file, fresh, { mode: 0o600 });
    return Buffer.from(fresh, "hex");
  }
}

function folderKeyFor(dir: string): Promise<Buffer> {
  let pending = folderKeys.get(dir);
  if (!pending) {
    pending = readFolderKey(dir);
    folderKeys.set(dir, pending);
    pending.catch(() => folderKeys.delete(dir));
  }
  return pending;
}

/** The key a source address is kept under in `dir`: 128 bits of an HMAC under the folder's own secret. */
export async function webPictureKey(dir: string, source: string): Promise<string> {
  return createHmac("sha256", await folderKeyFor(dir))
    .update(source)
    .digest("hex")
    .slice(0, 32);
}

async function findStored(dir: string, key: string): Promise<Stored | null> {
  for (const ext of WEB_PICTURE_EXTS) {
    const file = path.join(dir, webPictureFileName(key, ext));
    const stat = await fs.lstat(file).catch(() => null);
    if (stat?.isFile()) {
      return { ext, file };
    }
  }
  return null;
}

async function readStoredInfo(file: string): Promise<PictureInfo | null> {
  const handle = await fs.open(file, "r").catch(() => null);
  if (!handle) {
    return null;
  }
  try {
    const head = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return readPictureInfo(head.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

function rememberFailure(id: string, until: number): void {
  if (failures.size >= MAX_REMEMBERED_FAILURES) {
    const oldest = failures.keys().next();
    if (!oldest.done) {
      failures.delete(oldest.value);
    }
  }
  failures.set(id, until);
}

function failedRecently(id: string, now: number): boolean {
  const until = failures.get(id);
  if (until === undefined) {
    return false;
  }
  if (until > now) {
    return true;
  }
  failures.delete(id);
  return false;
}

/** Where the address a redacted log line names goes: origin and path, never the query. */
function forLog(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "(unparsable)";
  }
}

/**
 * The source address of a Brave thumbnail: imgs.search.brave.com is an
 * imgproxy, whose path is `/<signature>/<options>/<the source, base64url, cut
 * by slashes>`. Read only to name the kept picture; never fetched.
 */
function imgproxySource(pathname: string): string | null {
  const segments = pathname.split("/").filter(Boolean);
  let last = -1;
  segments.forEach((segment, index) => {
    if (/^[a-z]+:/i.test(segment)) {
      last = index;
    }
  });
  if (last < 0 || last === segments.length - 1) {
    return null;
  }
  const encoded = segments
    .slice(last + 1)
    .join("")
    .replace(/\.[a-z0-9]{2,5}$/i, "");
  try {
    const decoded = Buffer.from(encoded, "base64url").toString("utf8");
    const url = new URL(decoded);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** A word of a file name that is a hash, a long number or a code rather than a word. */
function isNoise(token: string): boolean {
  return (/\d/.test(token) && token.length >= 8) || (/^\d+$/.test(token) && token.length > 4);
}

/**
 * The readable name in a kept picture's address, from the source's file name
 * (`hp-omnibook-5-image-1` from `.../hp-omnibook-5-image-1_357aaf.jpg`), so
 * the agent can still tell what a picture shows from its address. Decoration
 * only: the route finds the picture by its key.
 */
export function webPictureName(source: string, role: WebPictureRole): string {
  const fallback = role === "preview" ? "picture" : role;
  let address = source;
  try {
    const parsed = new URL(source);
    if (parsed.hostname === "imgs.search.brave.com") {
      const original = imgproxySource(parsed.pathname);
      if (!original) {
        return fallback;
      }
      address = original;
    }
    const segments = new URL(address).pathname.split("/").filter(Boolean);
    let last = segments.at(-1) ?? "";
    try {
      last = decodeURIComponent(last);
    } catch {
      // Keep it as it is.
    }
    // Only a picture's own extension goes: a site's icon through Brave ends
    // in the site's name (`www.amazon.com`), which is the useful word.
    const words = last
      .replace(/\.(jpe?g|png|gif|webp|avif|ico|bmp|svgz?)$/i, "")
      .normalize("NFKD")
      .replace(/\p{M}+/gu, "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token && !isNoise(token));
    let name = "";
    for (const word of words) {
      const next = name ? `${name}-${word}` : word;
      if (next.length > WEB_PICTURE_NAME_MAX_CHARS) {
        break;
      }
      name = next;
    }
    return /[a-z]/.test(name) ? name : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The store for one turn's tools. Fetches are shared across every store in the
 * process: a picture kept once is not fetched again, and two calls for the
 * same picture at once make one fetch.
 */
export function createWebPictures(options: { deps?: Partial<WebPicturesDeps> } = {}): WebPictures {
  const deps: WebPicturesDeps = { ...defaultDeps, ...options.deps };

  const origin = (): string | null => {
    const raw = deps.origin();
    if (!raw) {
      return null;
    }
    try {
      const url = new URL(raw);
      if (url.protocol !== "https:" || url.username || url.password) {
        return null;
      }
      // The address a card would carry must pass the card's own check.
      const probe = checkMediaSource(`${url.origin}${webPicturePath("0".repeat(32), "picture", "jpg")}`);
      return probe.ok ? url.origin : null;
    } catch {
      return null;
    }
  };

  const fetchAndKeep = async (dir: string, key: string, id: string, source: string, opts: KeepOptions) => {
    try {
      const headers: Record<string, string> = {
        Accept: "image/webp,image/jpeg,image/png,image/gif,image/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "User-Agent": opts.userAgent || WEB_TOOLS_BROWSER_USER_AGENT,
      };
      if (opts.referer && /^https?:\/\//i.test(opts.referer)) {
        headers.Referer = opts.referer;
      }
      const fetched = await deps.fetchPicture(source, {
        headers,
        timeoutMs: WEB_PICTURE_LIMITS.timeoutMs,
        maxBytes: WEB_PICTURE_LIMITS.maxBytes,
        maxRedirects: WEB_PICTURE_LIMITS.maxRedirects,
      });
      const info = readPictureInfo(fetched.bytes);
      if (!info) {
        throw new WebPictureFetchError("type", "is not a JPEG, PNG, GIF or WebP");
      }
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, webPictureFileName(key, info.ext));
      const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
      await fs.writeFile(temporary, fetched.bytes, { mode: 0o600, flag: "wx" });
      await fs.rename(temporary, file);
      return { ext: info.ext, file, info } satisfies Stored;
    } catch (error) {
      rememberFailure(id, deps.now() + WEB_PICTURE_LIMITS.failureMemoryMs);
      logDebug(
        `[web-pictures] not kept (${opts.role}) ${forLog(source)}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  };

  return {
    active: () => origin() !== null,
    keep: async (source, opts) => {
      const base = origin();
      if (!base) {
        return null;
      }
      // The address is the page's or the search engine's claim: an https
      // address on a public name, no credentials, no SVG, before any network.
      const checked = checkMediaSource(source, { kind: "image" });
      if (!checked.ok || !("src" in checked.source)) {
        return null;
      }
      const url = checked.source.src;
      const dir = deps.dir();
      let key: string;
      try {
        key = await webPictureKey(dir, url);
      } catch {
        return null;
      }
      const id = `${dir}\u0000${key}`;
      let stored = await findStored(dir, key);
      if (!stored) {
        if (failedRecently(id, deps.now())) {
          return null;
        }
        let pending = inFlight.get(id);
        if (!pending) {
          pending = fetchAndKeep(dir, key, id, url, opts);
          inFlight.set(id, pending);
          void pending.finally(() => inFlight.delete(id));
        }
        stored = await pending;
      }
      if (!stored) {
        return null;
      }
      if (opts.minShortSide) {
        const info = stored.info ?? (await readStoredInfo(stored.file));
        const side = info ? shortSide(info) : undefined;
        if (side === undefined || side < opts.minShortSide) {
          return null;
        }
      }
      const address = `${base}${webPicturePath(key, webPictureName(url, opts.role), stored.ext)}`;
      const back = checkMediaSource(address, { kind: "image" });
      return back.ok && "src" in back.source ? { src: back.source.src } : null;
    },
  };
}

/** Run `work` over `items`, at most `limit` at a time, keeping the order of the answers. */
export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]);
    }
  });
  await Promise.all(lanes);
  return results;
}

export const __testing = {
  /** Forget the process's hashing keys, fetches and failures, between tests. */
  reset(): void {
    folderKeys.clear();
    inFlight.clear();
    failures.clear();
  },
};

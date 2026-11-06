/**
 * The fetched-picture store: every picture `web_search` and `web_fetch` hand
 * the agent is one a card can draw (lane web-pictures, private-repo/1p/plans/ui-cards/).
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
  parseWebPictureFileName,
  resolveWebPicturesDir,
  WEB_PICTURE_EXTS,
  WEB_PICTURE_LIFETIME_MS,
  WEB_PICTURE_NAME_MAX_CHARS,
  WEB_PICTURE_RENEW_AFTER_MS,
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
  /**
   * New pictures one turn may fetch, across web_search and web_fetch: the
   * pictures (thumbnails and previews) and, apart, the small site icons. A
   * picture already kept, or one a failure is remembered for, costs nothing.
   */
  perTurn: Object.freeze({ pictures: 40, logos: 40 }),
  /** The folder's ceiling: past it the sweep removes the pictures used longest ago. */
  maxFolderBytes: 256 * 1024 * 1024,
  /** How often the folder is swept, at most. */
  sweepEveryMs: 60 * 60 * 1000,
  /** A half-written file older than this is a crash's leftover. */
  leftoverAfterMs: 60 * 60 * 1000,
  /** The ceiling never evicts a picture kept more recently than this. */
  evictAfterMs: 10 * 60 * 1000,
  /** Pictures fetched at once in the whole process, across every turn. */
  processConcurrency: 12,
});

/** What one turn may still fetch. */
export type WebPictureBudget = { take: (role: WebPictureRole) => boolean };

/** A turn's budget: `perTurn` pictures and logos, spent one per new fetch. */
export function createWebPictureBudget(
  limits: { pictures: number; logos: number } = WEB_PICTURE_LIMITS.perTurn,
): WebPictureBudget {
  const left = { ...limits };
  return {
    take: (role) => {
      const kind = role === "logo" ? "logos" : "pictures";
      if (left[kind] <= 0) {
        return false;
      }
      left[kind] -= 1;
      return true;
    },
  };
}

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
  /** The instance's public address (`PLAYER_ONE_GATEWAY_PUBLIC_URL`, else `PLAYER_ONE_PUBLIC_URL`, as the card reads use). */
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
  // Written whole beside it, then linked into place, which fails when a key
  // is already there: no reader ever sees a half-written key, and two
  // processes making one at once agree on whichever landed first.
  const temporary = `${file}.${randomBytes(6).toString("hex")}.new`;
  await fs.writeFile(temporary, fresh, { mode: 0o600, flag: "wx" });
  try {
    await fs.link(temporary, file);
    return Buffer.from(fresh, "hex");
  } catch {
    const text = (await fs.readFile(file, "utf8").catch(() => "")).trim();
    if (/^[0-9a-f]{64}$/.test(text)) {
      return Buffer.from(text, "hex");
    }
    // A damaged key: replace it whole.
    await fs.rename(temporary, file);
    return Buffer.from(fresh, "hex");
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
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

/**
 * The kept picture for a key, while it lives: a picture last used more than
 * its lifetime ago is gone (the route no longer serves it) and is fetched
 * again, and one used again after a day has its lifetime renewed, so a
 * picture a card still shows stays.
 */
async function findStored(dir: string, key: string, now: number): Promise<Stored | null> {
  for (const ext of WEB_PICTURE_EXTS) {
    const file = path.join(dir, webPictureFileName(key, ext));
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile()) {
      continue;
    }
    if (now - stat.mtimeMs > WEB_PICTURE_LIFETIME_MS) {
      await fs.rm(file, { force: true }).catch(() => undefined);
      continue;
    }
    if (now - stat.mtimeMs > WEB_PICTURE_RENEW_AFTER_MS) {
      await fs.utimes(file, now / 1000, now / 1000).catch(() => undefined);
    }
    return { ext, file };
  }
  return null;
}

/**
 * The folder kept to its bounds: pictures past their lifetime removed, a
 * crash's half-written files removed, and past the size ceiling the pictures
 * used longest ago removed until it fits. Only names the store writes are
 * touched (the key file and anything else stay). Returns what it removed.
 */
export async function sweepWebPictures(
  dir: string,
  now: number,
  limits: { lifetimeMs?: number; maxFolderBytes?: number } = {},
): Promise<{ removed: number; keptBytes: number }> {
  const lifetimeMs = limits.lifetimeMs ?? WEB_PICTURE_LIFETIME_MS;
  const maxFolderBytes = limits.maxFolderBytes ?? WEB_PICTURE_LIMITS.maxFolderBytes;
  const youngest = now - WEB_PICTURE_LIMITS.evictAfterMs;
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const kept: Array<{ file: string; mtimeMs: number; size: number }> = [];
  let removed = 0;
  const remove = async (file: string) => {
    await fs.rm(file, { force: true }).catch(() => undefined);
    removed += 1;
  };
  for (const name of names) {
    const file = path.join(dir, name);
    const leftover =
      /\.[0-9a-f]{12}\.tmp$/.test(name) && parseWebPictureFileName(name.replace(/\.[0-9a-f]{12}\.tmp$/, ""));
    if (!leftover && !parseWebPictureFileName(name)) {
      continue;
    }
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile()) {
      continue;
    }
    if (leftover) {
      if (now - stat.mtimeMs > WEB_PICTURE_LIMITS.leftoverAfterMs) {
        await remove(file);
      }
      continue;
    }
    if (now - stat.mtimeMs > lifetimeMs) {
      await remove(file);
      continue;
    }
    kept.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
  }
  let total = kept.reduce((sum, entry) => sum + entry.size, 0);
  if (total > maxFolderBytes) {
    // Oldest first, and never one kept in the last few minutes: its address
    // may be on its way into a card.
    const evictable = kept.filter((entry) => entry.mtimeMs <= youngest).toSorted((a, b) => a.mtimeMs - b.mtimeMs);
    for (const oldest of evictable) {
      if (total <= maxFolderBytes) {
        break;
      }
      await remove(oldest.file);
      total -= oldest.size;
    }
  }
  return { removed, keptBytes: total };
}

const lastSweep = new Map<string, number>();
/** The bytes each folder holds, as the last sweep counted them and every write since added. */
const folderBytes = new Map<string, number>();

async function sweepAndCount(dir: string, now: number, maxFolderBytes: number): Promise<number> {
  lastSweep.set(dir, now);
  const { keptBytes } = await sweepWebPictures(dir, now, { maxFolderBytes });
  folderBytes.set(dir, keptBytes);
  return keptBytes;
}

/** Sweep the folder now and then: the first time a turn keeps a picture in it, and then at most hourly. */
function sweepNowAndThen(dir: string, now: number, maxFolderBytes: number): void {
  const last = lastSweep.get(dir);
  if (last !== undefined && now - last < WEB_PICTURE_LIMITS.sweepEveryMs) {
    return;
  }
  void sweepAndCount(dir, now, maxFolderBytes).catch(() => undefined);
}

/**
 * Whether the folder has room for another picture: under its ceiling as
 * counted, else after sweeping it at once. A folder full of pictures kept in
 * the last few minutes has none, and a new picture is left out until it has.
 */
async function hasRoom(dir: string, now: number, maxFolderBytes: number): Promise<boolean> {
  const known = folderBytes.get(dir);
  if (known !== undefined && known < maxFolderBytes) {
    return true;
  }
  try {
    return (await sweepAndCount(dir, now, maxFolderBytes)) < maxFolderBytes;
  } catch {
    return false;
  }
}

// One process-wide limit on fetches at once, whatever the turns and tools asking.
let fetching = 0;
const queued: Array<() => void> = [];

async function withFetchSlot<T>(work: () => Promise<T>): Promise<T> {
  if (fetching >= WEB_PICTURE_LIMITS.processConcurrency) {
    // The slot is handed over by the caller that frees it.
    await new Promise<void>((resolve) => queued.push(resolve));
  } else {
    fetching += 1;
  }
  try {
    return await work();
  } finally {
    const next = queued.shift();
    if (next) {
      next();
    } else {
      fetching -= 1;
    }
  }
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

/** The origin of the page a picture was found on, as the referrer a browser sends another site, or nothing. */
function refererOrigin(page: string | undefined): string | undefined {
  if (!page) {
    return undefined;
  }
  try {
    const url = new URL(page);
    return url.protocol === "https:" || url.protocol === "http:" ? `${url.origin}/` : undefined;
  } catch {
    return undefined;
  }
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
export function createWebPictures(
  options: { deps?: Partial<WebPicturesDeps>; budget?: WebPictureBudget; maxFolderBytes?: number } = {},
): WebPictures {
  const deps: WebPicturesDeps = { ...defaultDeps, ...options.deps };
  const budget = options.budget ?? createWebPictureBudget();
  const maxFolderBytes = options.maxFolderBytes ?? WEB_PICTURE_LIMITS.maxFolderBytes;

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
      // The page's origin, as a browser sends it to another site: never its
      // path or query, which may carry a token the picture's host must not see.
      const referer = refererOrigin(opts.referer);
      if (referer) {
        headers.Referer = referer;
      }
      const fetched = await withFetchSlot(() =>
        deps.fetchPicture(source, {
          headers,
          timeoutMs: WEB_PICTURE_LIMITS.timeoutMs,
          maxBytes: WEB_PICTURE_LIMITS.maxBytes,
          maxRedirects: WEB_PICTURE_LIMITS.maxRedirects,
        }),
      );
      const info = readPictureInfo(fetched.bytes);
      if (!info) {
        throw new WebPictureFetchError("type", "is not a JPEG, PNG, GIF or WebP");
      }
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, webPictureFileName(key, info.ext));
      const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
      await fs.writeFile(temporary, fetched.bytes, { mode: 0o600, flag: "wx" });
      await fs.rename(temporary, file);
      folderBytes.set(dir, (folderBytes.get(dir) ?? 0) + fetched.bytes.length);
      sweepNowAndThen(dir, deps.now(), maxFolderBytes);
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
      let stored = await findStored(dir, key, deps.now());
      if (!stored) {
        if (failedRecently(id, deps.now())) {
          return null;
        }
        let pending = inFlight.get(id);
        if (!pending) {
          // A new fetch: only with room in the folder, and the only thing
          // the turn's budget pays for.
          if (!(await hasRoom(dir, deps.now(), maxFolderBytes))) {
            logDebug("[web-pictures] the folder is full of pictures kept in the last few minutes");
            return null;
          }
          // Another ask may have started it while the room was counted.
          pending = inFlight.get(id);
          if (!pending) {
            if (!budget.take(opts.role)) {
              logDebug(`[web-pictures] the turn's ${opts.role === "logo" ? "logos" : "pictures"} are spent`);
              return null;
            }
            pending = fetchAndKeep(dir, key, id, url, opts);
            inFlight.set(id, pending);
            void pending.finally(() => inFlight.delete(id));
          }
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
  readFolderKey,
  /** Forget the process's hashing keys, fetches and failures, between tests. */
  reset(): void {
    folderKeys.clear();
    inFlight.clear();
    failures.clear();
    lastSweep.clear();
    folderBytes.clear();
  },
};

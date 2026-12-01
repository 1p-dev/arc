import crypto from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { SafeOpenError, readLocalFileSafely } from "../infra/fs-safe.js";
import { resolvePinnedHostname } from "../infra/net/ssrf.js";
import { resolveGlobalMap, resolveGlobalSingleton } from "../shared/global-singleton.js";
import { resolveConfigDir } from "../utils.js";
import { readGatewayMediaRetention } from "./gateway-retention.js";
import { detectMime, extensionForMime } from "./mime.js";

const resolveMediaDir = () => path.join(resolveConfigDir(), "media");
export const MEDIA_MAX_BYTES = 5 * 1024 * 1024; // 5MB default
const MAX_BYTES = MEDIA_MAX_BYTES;
const DEFAULT_TTL_MS = 2 * 60 * 1000; // 2 minutes
// Files are intentionally readable by non-owner UIDs so Docker sandbox containers can access
// inbound media. The containing state/media directories remain 0o700, which is the trust boundary.
const MEDIA_FILE_MODE = 0o644;
type CleanOldMediaOptions = {
  recursive?: boolean;
  pruneEmptyDirs?: boolean;
};
type RequestImpl = typeof httpRequest;
type ResolvePinnedHostnameImpl = typeof resolvePinnedHostname;

const defaultHttpRequestImpl: RequestImpl = httpRequest;
const defaultHttpsRequestImpl: RequestImpl = httpsRequest;
const defaultResolvePinnedHostnameImpl: ResolvePinnedHostnameImpl = resolvePinnedHostname;

let httpRequestImpl: RequestImpl = defaultHttpRequestImpl;
let httpsRequestImpl: RequestImpl = defaultHttpsRequestImpl;
let resolvePinnedHostnameImpl: ResolvePinnedHostnameImpl = defaultResolvePinnedHostnameImpl;

export function setMediaStoreNetworkDepsForTest(deps?: {
  httpRequest?: RequestImpl;
  httpsRequest?: RequestImpl;
  resolvePinnedHostname?: ResolvePinnedHostnameImpl;
}): void {
  httpRequestImpl = deps?.httpRequest ?? defaultHttpRequestImpl;
  httpsRequestImpl = deps?.httpsRequest ?? defaultHttpsRequestImpl;
  resolvePinnedHostnameImpl = deps?.resolvePinnedHostname ?? defaultResolvePinnedHostnameImpl;
}

/**
 * Sanitize a filename for cross-platform safety.
 * Removes chars unsafe on Windows/SharePoint/all platforms.
 * Keeps: alphanumeric, dots, hyphens, underscores, Unicode letters/numbers.
 */
function sanitizeFilename(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    return "";
  }
  const sanitized = trimmed.replace(/[^\p{L}\p{N}._-]+/gu, "_");
  // Collapse multiple underscores, trim leading/trailing, limit length
  return sanitized.replace(/_+/g, "_").replace(/^_|_$/g, "").slice(0, 60);
}

/**
 * Extract original filename from path if it matches the embedded format.
 * Pattern: {original}---{uuid}.{ext} → returns "{original}.{ext}"
 * Falls back to basename if no pattern match, or "file.bin" if empty.
 */
export function extractOriginalFilename(filePath: string): string {
  const basename = path.basename(filePath);
  if (!basename) {
    return "file.bin";
  } // Fallback for empty input

  const ext = path.extname(basename);
  const nameWithoutExt = path.basename(basename, ext);

  // Check for ---{uuid} pattern (36 chars: 8-4-4-4-12 with hyphens)
  const match = nameWithoutExt.match(/^(.+)---[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i);
  if (match?.[1]) {
    return `${match[1]}${ext}`;
  }

  return basename; // Fallback: use as-is
}

export function getMediaDir() {
  return resolveMediaDir();
}

export async function ensureMediaDir() {
  const mediaDir = resolveMediaDir();
  await fs.mkdir(mediaDir, { recursive: true, mode: 0o700 });
  return mediaDir;
}

function isMissingPathError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

async function retryAfterRecreatingDir<T>(dir: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!isMissingPathError(err)) {
      throw err;
    }
    // Recursive cleanup can prune an empty directory between mkdir and the later
    // file open/write. Recreate once and retry the media write path.
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    return await run();
  }
}

const MEDIA_CLEANUP_RACY_WINDOW_MS = 2_000;
const MAX_CACHED_MEDIA_DIRS = 2_048;

type CachedMediaDir = {
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  readAt: number;
  /** True when updated via our own write-through after matching the pre-write dir stat. */
  writeThrough: boolean;
  /** Surviving regular files in this directory: filename -> mtimeMs. */
  files: Map<string, number>;
  /** Earliest mtimeMs across `files`, or Infinity when no regular files exist. */
  minMtimeMs: number;
  /** Direct non-symlink subdirectory names. */
  subdirs: string[];
};

type MediaCleanupCacheState = {
  dirs: Map<string, CachedMediaDir>;
  counters: {
    dirListings: number;
    dirCacheHits: number;
    fileStats: number;
  };
};

const mediaCleanupCache = resolveGlobalSingleton<MediaCleanupCacheState>(
  Symbol.for("player-one.media.store.cleanup-cache"),
  () => ({
    dirs: new Map(),
    counters: { dirListings: 0, dirCacheHits: 0, fileStats: 0 },
  }),
);

/** Filesystem work counters for media cleanup tests and probes. */
export const mediaCleanupCounters = mediaCleanupCache.counters;

export function resetMediaCleanupCacheForTests(): void {
  mediaCleanupCache.dirs.clear();
  mediaCleanupCache.counters.dirListings = 0;
  mediaCleanupCache.counters.dirCacheHits = 0;
  mediaCleanupCache.counters.fileStats = 0;
}

function recomputeMinMtime(files: ReadonlyMap<string, number>): number {
  let min = Number.POSITIVE_INFINITY;
  for (const mtimeMs of files.values()) {
    if (mtimeMs < min) {
      min = mtimeMs;
    }
  }
  return min;
}

function lruGetMediaDir(dir: string): CachedMediaDir | undefined {
  const key = path.resolve(dir);
  const value = mediaCleanupCache.dirs.get(key);
  if (value) {
    mediaCleanupCache.dirs.delete(key);
    mediaCleanupCache.dirs.set(key, value);
  }
  return value;
}

function lruSetMediaDir(dir: string, entry: CachedMediaDir): void {
  const key = path.resolve(dir);
  mediaCleanupCache.dirs.delete(key);
  mediaCleanupCache.dirs.set(key, entry);
  while (mediaCleanupCache.dirs.size > MAX_CACHED_MEDIA_DIRS) {
    const oldest = mediaCleanupCache.dirs.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    mediaCleanupCache.dirs.delete(oldest);
  }
}

function sameMediaDirStat(cached: CachedMediaDir, dirStat: Awaited<ReturnType<typeof fs.lstat>>): boolean {
  return (
    cached.dev === dirStat.dev &&
    cached.ino === dirStat.ino &&
    cached.mtimeMs === dirStat.mtimeMs &&
    cached.ctimeMs === dirStat.ctimeMs
  );
}

function matchesCachedMediaDir(
  cached: CachedMediaDir,
  dirStat: Awaited<ReturnType<typeof fs.lstat>>,
  now: number,
): boolean {
  if (!sameMediaDirStat(cached, dirStat)) {
    return false;
  }
  if (cached.writeThrough) {
    return now - dirStat.mtimeMs >= MEDIA_CLEANUP_RACY_WINDOW_MS;
  }
  return cached.readAt - dirStat.mtimeMs >= MEDIA_CLEANUP_RACY_WINDOW_MS;
}

async function beginMediaDirWrite(dir: string): Promise<{ key: string; entry: CachedMediaDir } | null> {
  const key = path.resolve(dir);
  const cached = mediaCleanupCache.dirs.get(key);
  if (!cached) {
    return null;
  }
  const preStat = await fs.lstat(key).catch(() => null);
  if (!preStat || !preStat.isDirectory() || !sameMediaDirStat(cached, preStat)) {
    mediaCleanupCache.dirs.delete(key);
    return null;
  }
  return { key, entry: cached };
}

async function commitMediaDirWrite(
  handle: { key: string; entry: CachedMediaDir } | null,
  fileName: string,
  filePath: string,
): Promise<void> {
  if (!handle) {
    return;
  }
  const current = mediaCleanupCache.dirs.get(handle.key);
  if (current !== handle.entry) {
    return;
  }
  const [postDirStat, fileStat] = await Promise.all([
    fs.lstat(handle.key).catch(() => null),
    fs.lstat(filePath).catch(() => null),
  ]);
  if (
    !postDirStat ||
    !postDirStat.isDirectory() ||
    postDirStat.dev !== current.dev ||
    postDirStat.ino !== current.ino ||
    !fileStat ||
    !fileStat.isFile()
  ) {
    mediaCleanupCache.dirs.delete(handle.key);
    return;
  }
  current.files.set(fileName, fileStat.mtimeMs);
  if (fileStat.mtimeMs < current.minMtimeMs) {
    current.minMtimeMs = fileStat.mtimeMs;
  }
  current.mtimeMs = postDirStat.mtimeMs;
  current.ctimeMs = postDirStat.ctimeMs;
  current.readAt = Date.now();
  current.writeThrough = true;
}

export async function cleanOldMedia(ttlMs = DEFAULT_TTL_MS, options: CleanOldMediaOptions = {}) {
  const mediaDir = await ensureMediaDir();
  const now = Date.now();
  const recursive = options.recursive ?? false;
  const pruneEmptyDirs = recursive && (options.pruneEmptyDirs ?? false);

  const sweepDir = async (dir: string, isRoot: boolean): Promise<boolean> => {
    const resolvedDir = path.resolve(dir);
    const dirStat = await fs.lstat(resolvedDir).catch(() => null);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      mediaCleanupCache.dirs.delete(resolvedDir);
      return false;
    }

    const cached = lruGetMediaDir(resolvedDir);
    if (cached && matchesCachedMediaDir(cached, dirStat, now)) {
      mediaCleanupCache.counters.dirCacheHits += 1;
      let mutated = false;
      if (now - cached.minMtimeMs > ttlMs) {
        const expiredNames: string[] = [];
        for (const [name, mtimeMs] of cached.files) {
          if (now - mtimeMs > ttlMs) {
            expiredNames.push(name);
          }
        }
        for (const name of expiredNames) {
          const fullPath = path.join(resolvedDir, name);
          mediaCleanupCache.counters.fileStats += 1;
          const liveStat = await fs.lstat(fullPath).catch(() => null);
          if (!liveStat) {
            cached.files.delete(name);
            mutated = true;
            continue;
          }
          if (liveStat.isSymbolicLink() || !liveStat.isFile()) {
            cached.files.delete(name);
            continue;
          }
          if (now - liveStat.mtimeMs > ttlMs) {
            await fs.rm(fullPath, { force: true }).catch(() => {});
            cached.files.delete(name);
            mutated = true;
          } else {
            cached.files.set(name, liveStat.mtimeMs);
          }
        }
        cached.minMtimeMs = recomputeMinMtime(cached.files);
      }

      if (isRoot || recursive) {
        const survivingSubdirs: string[] = [];
        for (const subdirName of cached.subdirs) {
          const childPath = path.join(resolvedDir, subdirName);
          const childIsEmpty = await sweepDir(childPath, false);
          if (childIsEmpty) {
            const removed = await fs
              .rmdir(childPath)
              .then(() => true)
              .catch(() => false);
            if (removed) {
              mediaCleanupCache.dirs.delete(path.resolve(childPath));
              mutated = true;
              continue;
            }
          }
          survivingSubdirs.push(subdirName);
        }
        cached.subdirs = survivingSubdirs;
      }

      if (mutated) {
        const postStat = await fs.lstat(resolvedDir).catch(() => null);
        if (postStat && postStat.isDirectory() && postStat.dev === cached.dev && postStat.ino === cached.ino) {
          cached.mtimeMs = postStat.mtimeMs;
          cached.ctimeMs = postStat.ctimeMs;
          cached.readAt = Date.now();
          cached.writeThrough = true;
        } else {
          mediaCleanupCache.dirs.delete(resolvedDir);
        }
      }

      if (isRoot || !pruneEmptyDirs) {
        return false;
      }
      return cached.files.size === 0 && cached.subdirs.length === 0;
    }

    mediaCleanupCache.counters.dirListings += 1;
    const dirents = await fs.readdir(resolvedDir, { withFileTypes: true }).catch(() => null);
    if (!dirents) {
      mediaCleanupCache.dirs.delete(resolvedDir);
      return false;
    }

    const files = new Map<string, number>();
    const subdirs: string[] = [];
    let mutated = false;

    for (const entry of dirents) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(resolvedDir, entry.name);
      mediaCleanupCache.counters.fileStats += 1;
      const stat = await fs.lstat(fullPath).catch(() => null);
      if (!stat || stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        if (isRoot || recursive) {
          const childIsEmpty = await sweepDir(fullPath, false);
          if (childIsEmpty) {
            const removed = await fs
              .rmdir(fullPath)
              .then(() => true)
              .catch(() => false);
            if (removed) {
              mediaCleanupCache.dirs.delete(path.resolve(fullPath));
              mutated = true;
              continue;
            }
          }
        }
        subdirs.push(entry.name);
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }
      if (now - stat.mtimeMs > ttlMs) {
        await fs.rm(fullPath, { force: true }).catch(() => {});
        mutated = true;
      } else {
        files.set(entry.name, stat.mtimeMs);
      }
    }

    const finalDirStat = mutated ? await fs.lstat(resolvedDir).catch(() => null) : dirStat;
    if (finalDirStat && finalDirStat.isDirectory()) {
      lruSetMediaDir(resolvedDir, {
        dev: finalDirStat.dev,
        ino: finalDirStat.ino,
        mtimeMs: finalDirStat.mtimeMs,
        ctimeMs: finalDirStat.ctimeMs,
        readAt: Date.now(),
        writeThrough: mutated,
        files,
        minMtimeMs: recomputeMinMtime(files),
        subdirs,
      });
    } else {
      mediaCleanupCache.dirs.delete(resolvedDir);
    }

    if (isRoot || !pruneEmptyDirs) {
      return false;
    }
    const remainingEntries = await fs.readdir(resolvedDir).catch(() => null);
    return remainingEntries !== null && remainingEntries.length === 0;
  };

  await sweepDir(mediaDir, true);
}

function looksLikeUrl(src: string) {
  return /^https?:\/\//i.test(src);
}

/**
 * Download media to disk while capturing the first few KB for mime sniffing.
 */
async function downloadToFile(
  url: string,
  dest: string,
  headers?: Record<string, string>,
  maxRedirects = 5,
): Promise<{ headerMime?: string; sniffBuffer: Buffer; size: number }> {
  return await new Promise((resolve, reject) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      reject(new Error("Invalid URL"));
      return;
    }
    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      reject(new Error(`Invalid URL protocol: ${parsedUrl.protocol}. Only HTTP/HTTPS allowed.`));
      return;
    }
    const requestImpl = parsedUrl.protocol === "https:" ? httpsRequestImpl : httpRequestImpl;
    resolvePinnedHostnameImpl(parsedUrl.hostname)
      .then((pinned) => {
        const req = requestImpl(parsedUrl, { headers, lookup: pinned.lookup }, (res) => {
          // Follow redirects
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {
            const location = res.headers.location;
            if (!location || maxRedirects <= 0) {
              reject(new Error(`Redirect loop or missing Location header`));
              return;
            }
            const redirectUrl = new URL(location, url).href;
            resolve(downloadToFile(redirectUrl, dest, headers, maxRedirects - 1));
            return;
          }
          if (!res.statusCode || res.statusCode >= 400) {
            reject(new Error(`HTTP ${res.statusCode ?? "?"} downloading media`));
            return;
          }
          let total = 0;
          const sniffChunks: Buffer[] = [];
          let sniffLen = 0;
          const out = createWriteStream(dest, { mode: MEDIA_FILE_MODE });
          res.on("data", (chunk) => {
            total += chunk.length;
            if (sniffLen < 16384) {
              sniffChunks.push(chunk);
              sniffLen += chunk.length;
            }
            if (total > MAX_BYTES) {
              req.destroy(new Error("Media exceeds 5MB limit"));
            }
          });
          pipeline(res, out)
            .then(() => {
              const sniffBuffer = Buffer.concat(sniffChunks, Math.min(sniffLen, 16384));
              const rawHeader = res.headers["content-type"];
              const headerMime = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
              resolve({
                headerMime,
                sniffBuffer,
                size: total,
              });
            })
            .catch(reject);
        });
        req.on("error", reject);
        req.end();
      })
      .catch(reject);
  });
}

export type SavedMedia = {
  id: string;
  path: string;
  size: number;
  contentType?: string;
};

/**
 * The shape `buildSavedMediaId` gives a stored file: an optional sanitised
 * original name and `---`, a random UUID, an optional extension.
 */
const SAVED_MEDIA_ID_RE =
  /^(?:[\p{L}\p{N}._-]{1,60}---)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.[A-Za-z0-9]{1,16})?$/u;

/** Is `id` a file name the media store could have written? */
export function isSavedMediaId(id: string): boolean {
  return SAVED_MEDIA_ID_RE.test(id);
}

function buildSavedMediaId(params: { baseId: string; ext: string; originalFilename?: string }): string {
  if (!params.originalFilename) {
    return params.ext ? `${params.baseId}${params.ext}` : params.baseId;
  }

  const base = path.parse(params.originalFilename).name;
  const sanitized = sanitizeFilename(base);
  return sanitized ? `${sanitized}---${params.baseId}${params.ext}` : `${params.baseId}${params.ext}`;
}

function buildSavedMediaResult(params: { dir: string; id: string; size: number; contentType?: string }): SavedMedia {
  return {
    id: params.id,
    path: path.join(params.dir, params.id),
    size: params.size,
    contentType: params.contentType,
  };
}

async function writeSavedMediaBuffer(params: { dir: string; id: string; buffer: Buffer }): Promise<string> {
  const dest = path.join(params.dir, params.id);
  const writeHandle = await beginMediaDirWrite(params.dir);
  await retryAfterRecreatingDir(params.dir, () => fs.writeFile(dest, params.buffer, { mode: MEDIA_FILE_MODE }));
  await commitMediaDirWrite(writeHandle, params.id, dest);
  return dest;
}

export type SaveMediaSourceErrorCode = "invalid-path" | "not-found" | "not-file" | "path-mismatch" | "too-large";

export class SaveMediaSourceError extends Error {
  code: SaveMediaSourceErrorCode;

  constructor(code: SaveMediaSourceErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.name = "SaveMediaSourceError";
  }
}

function toSaveMediaSourceError(err: SafeOpenError): SaveMediaSourceError {
  switch (err.code) {
    case "symlink":
      return new SaveMediaSourceError("invalid-path", "Media path must not be a symlink", {
        cause: err,
      });
    case "not-file":
      return new SaveMediaSourceError("not-file", "Media path is not a file", { cause: err });
    case "path-mismatch":
      return new SaveMediaSourceError("path-mismatch", "Media path changed during read", {
        cause: err,
      });
    case "too-large":
      return new SaveMediaSourceError("too-large", "Media exceeds 5MB limit", { cause: err });
    case "not-found":
      return new SaveMediaSourceError("not-found", "Media path does not exist", { cause: err });
    case "outside-workspace":
      return new SaveMediaSourceError("invalid-path", "Media path is outside workspace root", {
        cause: err,
      });
    case "invalid-path":
    default:
      return new SaveMediaSourceError("invalid-path", "Media path is not safe to read", {
        cause: err,
      });
  }
}

export async function saveMediaSource(
  source: string,
  headers?: Record<string, string>,
  subdir = "",
): Promise<SavedMedia> {
  const baseDir = resolveMediaDir();
  const dir = subdir ? path.join(baseDir, subdir) : baseDir;
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  // The standalone media host's save-time sweep, with the same two-minute TTL
  // as its timer (media/server.ts). Where the gateway owns media retention
  // (gateway-retention.ts) it is skipped like the timer: the gateway's
  // media-cleanup job sweeps this directory with media.ttlHours, or keeps
  // everything when none is set.
  if (!readGatewayMediaRetention()) {
    await cleanOldMedia(DEFAULT_TTL_MS, { recursive: false });
  }
  const baseId = crypto.randomUUID();
  if (looksLikeUrl(source)) {
    const writeHandle = await beginMediaDirWrite(dir);
    const tempDest = path.join(dir, `${baseId}.tmp`);
    const { headerMime, sniffBuffer, size } = await retryAfterRecreatingDir(dir, () =>
      downloadToFile(source, tempDest, headers),
    );
    const mime = await detectMime({
      buffer: sniffBuffer,
      headerMime,
      filePath: source,
    });
    const ext = extensionForMime(mime) ?? path.extname(new URL(source).pathname);
    const id = buildSavedMediaId({ baseId, ext });
    const finalDest = path.join(dir, id);
    await fs.rename(tempDest, finalDest);
    await commitMediaDirWrite(writeHandle, id, finalDest);
    return buildSavedMediaResult({ dir, id, size, contentType: mime });
  }
  // local path
  try {
    const { buffer, stat } = await readLocalFileSafely({ filePath: source, maxBytes: MAX_BYTES });
    const mime = await detectMime({ buffer, filePath: source });
    const ext = extensionForMime(mime) ?? path.extname(source);
    const id = buildSavedMediaId({ baseId, ext });
    await writeSavedMediaBuffer({ dir, id, buffer });
    return buildSavedMediaResult({ dir, id, size: stat.size, contentType: mime });
  } catch (err) {
    if (err instanceof SafeOpenError) {
      throw toSaveMediaSourceError(err);
    }
    throw err;
  }
}

/**
 * The limit each saved file was admitted under, by absolute path: the
 * `maxBytes` the channel passed to `saveMediaBuffer`, which is the channel's own
 * effective inbound limit (Telegram's 100 MB default, a configured
 * `mediaMaxMb`, ...), or this store's default when it passed none. The channel
 * stays the one owner of that number; this only remembers what it decided, so a
 * later step that copies the file (the chat-workspace import of a message's
 * files) holds it to exactly the limit it came in under, never a second guess.
 *
 * In memory and bounded: the copy follows the save within the same message's
 * handling. One map per process, shared by every module graph that loads this
 * store (core, and the channel plugins through the SDK).
 */
const admissionLimits = resolveGlobalMap<string, number>(Symbol.for("player-one.media.store.admission-limits"));
const ADMISSION_LIMITS_KEPT = 4096;

function rememberAdmissionLimit(filePath: string, maxBytes: number): void {
  const key = path.resolve(filePath);
  admissionLimits.delete(key);
  admissionLimits.set(key, maxBytes);
  while (admissionLimits.size > ADMISSION_LIMITS_KEPT) {
    const oldest = admissionLimits.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    admissionLimits.delete(oldest);
  }
}

/** The limit `filePath` was admitted under by `saveMediaBuffer` in this process, if it was. */
export function mediaAdmissionLimit(filePath: string): number | undefined {
  return admissionLimits.get(path.resolve(filePath));
}

export async function saveMediaBuffer(
  buffer: Buffer,
  contentType?: string,
  subdir = "inbound",
  maxBytes = MAX_BYTES,
  originalFilename?: string,
): Promise<SavedMedia> {
  if (buffer.byteLength > maxBytes) {
    throw new Error(`Media exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)}MB limit`);
  }
  const dir = path.join(resolveMediaDir(), subdir);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const uuid = crypto.randomUUID();
  const headerExt = extensionForMime(contentType?.split(";")[0]?.trim() ?? undefined);
  const mime = await detectMime({ buffer, headerMime: contentType });
  const ext = headerExt ?? extensionForMime(mime) ?? "";
  const id = buildSavedMediaId({ baseId: uuid, ext, originalFilename });
  const saved = await writeSavedMediaBuffer({ dir, id, buffer });
  rememberAdmissionLimit(saved, maxBytes);
  return buildSavedMediaResult({ dir, id, size: buffer.byteLength, contentType: mime });
}

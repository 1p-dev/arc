/**
 * PowerPoint preview for the Workspace file route: a .pptx/.ppt as a PDF,
 * converted by headless LibreOffice and cached in a gateway-only state path
 * (`resolvePptxPreviewCacheRoot`).
 *
 * The deck is opened through the safe reader (the descriptor walk, no link
 * anywhere on the way) and identified by its opened handle's own `fstat`. A
 * deck whose bytes were converted before, still cached, is answered from that
 * identity with no copy, so the Range requests a PDF viewer fires for one deck
 * cost one conversion, not one copy each. A deck not seen before is copied out
 * of the handle into a private work directory, hashed as it is copied, and
 * LibreOffice converts that copy, run as "Download as PDF" runs it
 * (`pdf-export/office-pdf.ts`); the cache is keyed by the hash of the bytes
 * read, so a cached PDF is always the conversion of bytes read inside the
 * workspace. Conversions are capped as "Download as PDF" caps them, and the
 * slot is taken before the copy, so the copies on disk are bounded too.
 *
 * Before 2026-10-20 the route checked the path, LibreOffice opened it by name a
 * moment later, and the result was cached under the path, size and
 * modification time: a link swapped in meanwhile was followed, and other bytes
 * with the same three were answered with the first bytes' PDF (adversarial
 * review of Download as PDF). The copy on every request, the Range floods and
 * the missing cap it left were closed by the review's follow-up (S1).
 */
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { playerOneStatePath } from "../canon/paths.js";
import { resolveSystemSoffice } from "../infra/system-soffice.js";
import type { OpenedEntry } from "../knowledge/memory-space-open-step.js";
import { withSafeExistingFileAsync } from "../knowledge/memory-space-safe-read.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { officeSourceName, runOfficeConversion, type OfficeRunner } from "./pdf-export/office-pdf.js";

const DEFAULT_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_SOURCE_BYTES = 512 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
/** Conversions running at once, as "Download as PDF" caps them (`workspace-pdf-route.ts`). */
const DEFAULT_MAX_CONCURRENT = 2;
/** How many deck identities the content-key memo remembers; past this the oldest go. */
const IDENTITY_MEMO_MAX = 4096;
/**
 * How much older than the end of its copy a deck's ctime must be before its
 * identity is remembered (git's "racy clean" rule). Linux before 6.13 stamps
 * mtime and ctime from the coarse clock, one 1 to 10 ms tick, and HFS+ and FAT
 * to 1 or 2 s, so a same-size rewrite in the tick of the fstat can keep the
 * whole identity; a deck too fresh to trust is copied again next time, which
 * costs one copy just after a write and nothing once it settles.
 */
const RACY_CLEAN_MARGIN_MS = 2_000;
/**
 * How far past the conversion deadline a work directory's age must be before
 * the sweep treats it as left behind by a crash or restart mid-copy or
 * mid-conversion. A live run's directory is never older than the copy plus
 * the deadline, and the copy of the largest deck takes seconds.
 */
const WORK_DIR_STALE_MARGIN_MS = 10 * 60 * 1000;
const COPY_CHUNK_BYTES = 1024 * 1024;
/** The safe reader's answers for a link or the wrong kind of file, and for anything else it cannot read. */
const UNSAFE = "pptx_preview_unsafe";
const UNREADABLE = "pptx_preview_unreadable";

export type PptxPreviewRunner = OfficeRunner;

export interface PptxPreviewServiceOptions {
  cacheRoot?: string;
  cacheMaxAgeMs?: number;
  maxSourceBytes?: number;
  timeoutMs?: number;
  maxConcurrent?: number;
  /** The wall clock the racy-clean rule compares a deck's ctime with; tests move it on. */
  now?: () => number;
  sofficePath?: string;
  runner?: PptxPreviewRunner;
}

/**
 * A deck's identity from the opened handle's own `fstat`, with the extension it
 * is converted under: enough that the same bytes never need hashing twice, and
 * trustworthy because it comes from the handle, not the path. `ctime` moves on
 * any write and cannot be set back from user space, so bytes that changed
 * cannot keep an identity, provided the clock ticked between the write and the
 * fstat (`RACY_CLEAN_MARGIN_MS` covers a coarse clock). The extension is in it
 * because it picks LibreOffice's import filter: one inode linked as `x.ppt` and
 * `x.pptx` is two conversions, as its content key says.
 */
function fileIdentity(stats: OpenedEntry["stats"], extension: string): string {
  return `${extension}:${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

/** A deck in its workspace: the workspace's real root, and the deck's path inside it. */
export type PptxPreviewSource = { root: string; path: string };

export type PptxPreviewRefusal = { kind: "refused"; reason: "missing" | "unsafe" | "too_large" };

/**
 * The cached PDF and the key it is cached under (the hash of the deck's bytes),
 * or why there is none: no file there, a link or something other than a file
 * on the way, or a deck over the byte cap.
 */
export type PptxPreview = { kind: "pdf"; path: string; key: string } | PptxPreviewRefusal;

export interface PptxPreviewService {
  /** Throws when LibreOffice is missing, fails, times out or writes no PDF. */
  renderPdf(source: PptxPreviewSource): Promise<PptxPreview>;
}

export function isPowerPointPath(filePath: string): boolean {
  const extension = extname(filePath).toLowerCase();
  return extension === ".pptx" || extension === ".ppt";
}

/**
 * Where the converted PDFs and the conversion work directories live: the state
 * dir's runtime cache, which a backup leaves behind (`backup/census.ts`,
 * `state/cache`). It is gateway-only: it is not one of the media roots that
 * outbound delivery reads (`media/local-roots.ts`), and it is registered as a
 * protected tree so an agent's file tools cannot write a PDF here for an
 * operator to preview or read one from here to attach
 * (`infra/agent-protected-path.ts`). Before 2026-10-20 the cache sat under the
 * managed temp root, which agents are told to write to and outbound media may
 * read, so an agent could plant a PDF under its deck's known key (adversarial
 * review, S3).
 */
export function resolvePptxPreviewCacheRoot(): string {
  return playerOneStatePath("cache", "pptx-preview");
}

class SourceTooLarge extends Error {}

/**
 * Copies the opened deck to `destination`, created afresh and owner-only, and
 * answers the SHA-256 of what it copied. The extension leads the hash: it
 * picks LibreOffice's import filter, so it is part of what is converted.
 */
async function copyHashed(
  opened: OpenedEntry,
  destination: string,
  extension: string,
  maxBytes: number,
): Promise<string> {
  if (opened.stats.size > maxBytes) {
    throw new SourceTooLarge();
  }
  const hash = createHash("sha256").update(extension).update("\0");
  const out = await open(destination, "w", 0o600);
  try {
    const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      const { bytesRead } = await opened.handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        return hash.digest("hex");
      }
      total += bytesRead;
      if (total > maxBytes) {
        // It grew after it was opened.
        throw new SourceTooLarge();
      }
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      for (let written = 0; written < chunk.length; ) {
        written += (await out.write(chunk, written, chunk.length - written)).bytesWritten;
      }
    }
  } finally {
    await out.close();
  }
}

/** Thrown when more conversions are already running than the cap allows; the route answers 503. */
class PreviewBusy extends Error {}

/** A cached PDF is a regular file of its own, never a link. */
async function isCachedPdf(filePath: string): Promise<boolean> {
  try {
    const entry = await lstat(filePath);
    return entry.isFile() && entry.size > 0;
  } catch {
    return false;
  }
}

export function createPptxPreviewService(options: PptxPreviewServiceOptions = {}): PptxPreviewService {
  const cacheRoot = resolve(options.cacheRoot ?? resolvePptxPreviewCacheRoot());
  const cacheMaxAgeMs = options.cacheMaxAgeMs ?? DEFAULT_CACHE_MAX_AGE_MS;
  const maxSourceBytes = options.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const now = options.now ?? Date.now;
  const inFlight = new Map<string, Promise<void>>();
  // Each known deck identity to the content key of the PDF it converts to, so a
  // warm deck is answered without copying or hashing it again.
  const identityMemo = new Map<string, string>();
  // Requests for one identity whose copy and conversion are under way, so the
  // several Range requests a PDF viewer fires for one deck share one copy.
  const identityInFlight = new Map<string, Promise<PptxPreview>>();
  let running = 0;
  let lastCleanupAt = 0;

  function rememberIdentity(identity: string, key: string): void {
    identityMemo.delete(identity);
    identityMemo.set(identity, key);
    while (identityMemo.size > IDENTITY_MEMO_MAX) {
      const oldest = identityMemo.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      identityMemo.delete(oldest);
    }
  }

  const cachePathForKey = (key: string): string => join(cacheRoot, `${key}.pdf`);

  /**
   * At most hourly: cached PDFs older than the cache's age, and work directories
   * older than the conversion deadline plus a margin. The cache is on the
   * persistent state volume (`resolvePptxPreviewCacheRoot`), out of the managed
   * temp reaper's reach, so a `.work-*` directory a crash or restart left mid-copy,
   * holding a deck copy of up to the byte cap, would otherwise stay for good
   * (round-2 review, R2). Only real directories are removed, never a link.
   */
  async function cleanupStaleCache(at: number): Promise<void> {
    if (at - lastCleanupAt < Math.min(cacheMaxAgeMs, 60 * 60 * 1000)) {
      return;
    }
    lastCleanupAt = at;
    let entries: string[];
    try {
      entries = await readdir(cacheRoot);
    } catch {
      return;
    }
    const workDirMaxAgeMs = timeoutMs + WORK_DIR_STALE_MARGIN_MS;
    await Promise.all(
      entries.map(async (entry) => {
        const isPdf = entry.endsWith(".pdf");
        const isWorkDir = entry.startsWith(".work-");
        if (!isPdf && !isWorkDir) {
          return;
        }
        const entryPath = join(cacheRoot, entry);
        try {
          const entryStat = await lstat(entryPath);
          if (isPdf && at - entryStat.mtimeMs > cacheMaxAgeMs) {
            await rm(entryPath, { force: true });
          } else if (isWorkDir && entryStat.isDirectory() && at - entryStat.mtimeMs > workDirMaxAgeMs) {
            await rm(entryPath, { recursive: true, force: true });
          }
        } catch {
          // Another request or the operating system may have removed it.
        }
      }),
    );
  }

  async function convert(deck: string, workDir: string, cachePath: string): Promise<void> {
    // Resolved per conversion, so LibreOffice installed after boot is found without a restart.
    const sofficePath = options.sofficePath?.trim() || resolveSystemSoffice();
    if (!sofficePath) {
      throw new Error("LibreOffice is not installed on this host");
    }
    const pdf = await runOfficeConversion({
      sourcePath: deck,
      workDir,
      sofficePath,
      timeoutMs,
      runner: options.runner,
    });
    await chmod(pdf, 0o600);
    await rename(pdf, cachePath);
  }

  /** One conversion per key at a time: a second request for the same bytes waits for the first. */
  function convertOnce(key: string, deck: string, workDir: string, cachePath: string): Promise<void> {
    const current = inFlight.get(key);
    if (current) {
      return current;
    }
    const pending = convert(deck, workDir, cachePath).finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, pending);
    return pending;
  }

  /**
   * A deck not in the memo, or whose cached PDF has gone: copy it out of the
   * handle and convert the copy. A conversion slot is taken before the copy, so
   * the cap bounds the copies on disk as well as the LibreOffice runs, and the
   * copy and conversion are shared with any concurrent request for the same
   * identity (`identityInFlight`). The extension picks LibreOffice's filter.
   */
  async function convertFromHandle(opened: OpenedEntry, identity: string, extension: string): Promise<PptxPreview> {
    if (running >= maxConcurrent) {
      throw new PreviewBusy("Too many PowerPoint previews are converting at once");
    }
    running += 1;
    // The slot goes back in the `finally` whatever fails, mkdtemp included: a
    // full or over-quota volume (ENOSPC, EDQUOT) or a full descriptor table
    // must not leave it taken, or every cold preview answers 503 until restart.
    let workDir: string | undefined;
    try {
      workDir = await mkdtemp(join(cacheRoot, ".work-"));
      const deck = join(workDir, officeSourceName(extension));
      let key: string;
      try {
        key = await copyHashed(opened, deck, extension, maxSourceBytes);
      } catch (error) {
        if (error instanceof SourceTooLarge) {
          return { kind: "refused", reason: "too_large" };
        }
        throw error;
      }
      // Remembered only when the deck is settled: unchanged by a fresh fstat of the
      // handle now the copy is done, and its ctime older than the copy's end by the
      // racy-clean margin, so a rewrite in the same clock tick cannot hide behind it.
      const settled = await opened.handle.stat();
      if (fileIdentity(settled, extension) === identity && now() - settled.ctimeMs >= RACY_CLEAN_MARGIN_MS) {
        rememberIdentity(identity, key);
      }
      const cachePath = cachePathForKey(key);
      if (!(await isCachedPdf(cachePath))) {
        await convertOnce(key, deck, workDir, cachePath);
      }
      return { kind: "pdf", path: cachePath, key };
    } finally {
      running -= 1;
      if (workDir) {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  /**
   * The preview for the deck already opened through the safe reader. A warm
   * identity whose PDF is still cached is answered with one `fstat` and one
   * `lstat`, no copy; everything else goes to `convertFromHandle`, deduplicated
   * by identity so one deck's Range requests do not each copy it.
   */
  async function previewOpenedDeck(opened: OpenedEntry, extension: string): Promise<PptxPreview> {
    const identity = fileIdentity(opened.stats, extension);
    const known = identityMemo.get(identity);
    if (known && (await isCachedPdf(cachePathForKey(known)))) {
      return { kind: "pdf", path: cachePathForKey(known), key: known };
    }
    if (opened.stats.size > maxSourceBytes) {
      return { kind: "refused", reason: "too_large" };
    }
    const current = identityInFlight.get(identity);
    if (current) {
      return current;
    }
    const pending = convertFromHandle(opened, identity, extension).finally(() => {
      identityInFlight.delete(identity);
    });
    identityInFlight.set(identity, pending);
    return pending;
  }

  return {
    async renderPdf(source: PptxPreviewSource): Promise<PptxPreview> {
      if (!isPowerPointPath(source.path)) {
        throw new Error("PowerPoint preview only accepts .pptx or .ppt files");
      }
      await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
      await chmod(cacheRoot, 0o700);
      void cleanupStaleCache(now());

      const extension = extname(source.path).toLowerCase();
      try {
        const preview = await withSafeExistingFileAsync(source.root, source.path, UNSAFE, UNREADABLE, (opened) =>
          previewOpenedDeck(opened, extension),
        );
        return preview ?? { kind: "refused", reason: "missing" };
      } catch (error) {
        if ((error as Error | undefined)?.message === UNSAFE) {
          return { kind: "refused", reason: "unsafe" };
        }
        throw error;
      }
    },
  };
}

/**
 * The default service is one per process, not one per module graph: its
 * in-flight map is what makes two concurrent requests for the same deck one
 * conversion, and its cleanup clock is what keeps the sweep to once an hour.
 * The plugin loader evaluates this module a second time, so a module-scoped
 * instance would be two of each. Proven by
 * `pptx-preview.plugin-graph-singleton.test.ts`.
 */
const DEFAULT_PPTX_PREVIEW_SERVICE_KEY: unique symbol = Symbol.for(
  "player-one.workspaces.pptx-preview",
) as unknown as typeof DEFAULT_PPTX_PREVIEW_SERVICE_KEY;

const defaultPptxPreviewService = resolveGlobalSingleton<PptxPreviewService>(DEFAULT_PPTX_PREVIEW_SERVICE_KEY, () =>
  createPptxPreviewService(),
);

export function renderPowerPointPreviewPdf(source: PptxPreviewSource): Promise<PptxPreview> {
  return defaultPptxPreviewService.renderPdf(source);
}

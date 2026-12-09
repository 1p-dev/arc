// Read-only, fail-closed fallback for reading explicit chat `title` and source
// `projectId` from already-extracted staged `chat.json` files when an import's
// `diffJson` predates PR #1136 (and therefore has no `chatTitle` / `projectId`
// recorded on its chat rows).
//
// Strictly read-only and non-blocking by construction:
//   - never calls `mkdir`, never writes to disk or SQLite, never re-previews
//   - never opens `.zip` or `.zip.age` archive parts (stays free of `yauzl`)
//   - uses async `fs/promises` I/O and yields with `yieldTurnIfDue` so it never
//     stalls the gateway event loop
//   - refuses symlinks at every level (staging dir, extracted dir, intermediate
//     segments and leaf files via `O_NOFOLLOW`), path escapes, non-regular files
//     and oversized files
//   - reads only `title` and `projectId` from `chat.json` — never `catalogue`,
//     `firstText`, `runtime`, `attachments` or `transcript.jsonl`.

import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { join, relative } from "node:path";
import { yieldTurnIfDue } from "../shared/event-loop-turns.js";
import { parsePartFileName } from "./full-contracts.js";
import { importStagingPath } from "./import-staging-dir.js";
import { resolveUnderRoot } from "./restore-roots.js";

const EXTRACTED_DIRNAME = "extracted";
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_STAGING_INDEX_BYTES = 1024 * 1024;
const YIELD_CHECK_STRIDE = 64;

/** Maximum size of a single staged `chat.json` read by the fallback (1 MiB). */
export const MAX_STAGED_CHAT_JSON_BYTES = 1024 * 1024;

/** Maximum size of a staged manifest read by the fallback (64 MiB, matching `MAX_MANIFEST_BYTES`). */
export const MAX_STAGED_MANIFEST_BYTES = 64 * 1024 * 1024;

const OPEN_READ_NOFOLLOW_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

/** Only a chat's own primary bundle under `extracted/chats/<segment>/chat.json` may be read. */
const STAGED_CHAT_BUNDLE_PATH_RE = /^chats\/[^/\\]+\/chat\.json$/;

export interface StagedChatMeta {
  /** Explicit `title` from `chat.json`, or `null` when absent/empty. */
  chatTitle: string | null;
  /** Source `projectId` from `chat.json`, when present and non-empty. */
  projectId?: string;
}

async function isRealDirectory(dir: string): Promise<boolean> {
  try {
    const st = await lstat(dir);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Async counterpart to `assertNoSymlinkBelow`: refuses any symlink segment below `dir`. */
async function assertNoSymlinkBelowAsync(dir: string, abs: string): Promise<void> {
  const segments = relative(dir, abs).split(/[\\/]/).filter(Boolean);
  let current = dir;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    let st;
    try {
      st = await lstat(current);
    } catch {
      return;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`staged path passes through a non-directory or link: ${relative(dir, current)}`);
    }
  }
}

function isStagingOwnSegment(segment: string): boolean {
  return (
    segment.startsWith(".staging.json") ||
    segment === ".incoming" ||
    segment === EXTRACTED_DIRNAME ||
    parsePartFileName(segment) !== null ||
    /^export-[0-9a-z]{1,64}\.master-manifest/i.test(segment)
  );
}

/**
 * Open one regular file strictly under `rootDir` without following symlinks at
 * any segment, refusing anything larger than `maxBytes` before and during read.
 * Returns `null` on any refusal or I/O error (fail closed).
 */
async function readBoundedRegularFileUnderRoot(
  rootDir: string,
  relPath: string,
  maxBytes: number,
): Promise<Buffer | null> {
  let abs: string;
  try {
    abs = resolveUnderRoot(rootDir, relPath);
    await assertNoSymlinkBelowAsync(rootDir, abs);
  } catch {
    return null;
  }
  let handle: FileHandle;
  try {
    handle = await open(abs, OPEN_READ_NOFOLLOW_FLAGS);
  } catch {
    return null;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > maxBytes) {
      return null;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      await yieldTurnIfDue();
      const remaining = maxBytes + 1 - total;
      const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
      const { bytesRead } = await handle.read(buf, 0, buf.length, total);
      if (bytesRead === 0) {
        return Buffer.concat(chunks, total);
      }
      chunks.push(buf.subarray(0, bytesRead));
      total += bytesRead;
      if (total > maxBytes) {
        return null;
      }
    }
  } catch {
    return null;
  } finally {
    try {
      await handle.close();
    } catch {
      // ignore close errors on a failed read
    }
  }
}

function readJsonObject(buf: Buffer | null): Record<string, unknown> | null {
  if (!buf) {
    return null;
  }
  try {
    const parsed = JSON.parse(buf.toString("utf-8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * True only when `.staging.json` explicitly records `encrypted: false`.
 * Mirrors `readMasterManifest`: an encrypted (or unknown) staging never trusts
 * a plaintext prepared-set sidecar manifest.
 */
async function isStagingExplicitlyPlain(stagingDir: string): Promise<boolean> {
  const index = readJsonObject(
    await readBoundedRegularFileUnderRoot(stagingDir, ".staging.json", MAX_STAGING_INDEX_BYTES),
  );
  return index?.encrypted === false;
}

async function readStagedChatPaths(stagingDir: string, maxManifestBytes: number): Promise<Map<string, string>> {
  const paths = new Map<string, string>();
  let manifestBuf: Buffer | null = null;
  if (await isStagingExplicitlyPlain(stagingDir)) {
    try {
      const sidecar = (await readdir(stagingDir)).find(
        (name) => name.endsWith(".master-manifest.json") && !name.includes("/") && !name.includes("\\"),
      );
      if (sidecar) {
        manifestBuf = await readBoundedRegularFileUnderRoot(stagingDir, sidecar, maxManifestBytes);
      }
    } catch {
      manifestBuf = null;
    }
  }
  if (!manifestBuf) {
    manifestBuf = await readBoundedRegularFileUnderRoot(stagingDir, "manifest.json", maxManifestBytes);
  }
  const manifest = readJsonObject(manifestBuf);
  if (!manifest || !Array.isArray(manifest.entities)) {
    return paths;
  }
  for (let i = 0; i < manifest.entities.length; i += 1) {
    if (i > 0 && i % YIELD_CHECK_STRIDE === 0) {
      await yieldTurnIfDue();
    }
    const rawEntity = manifest.entities[i];
    if (!rawEntity || typeof rawEntity !== "object" || Array.isArray(rawEntity)) {
      continue;
    }
    const entity = rawEntity as Record<string, unknown>;
    if (entity.type !== "chat" || typeof entity.id !== "string" || typeof entity.path !== "string") {
      continue;
    }
    if (!STAGED_CHAT_BUNDLE_PATH_RE.test(entity.path)) {
      continue;
    }
    const firstSegment = entity.path.split("/")[0] ?? "";
    if (!firstSegment || isStagingOwnSegment(firstSegment)) {
      continue;
    }
    paths.set(entity.id, entity.path);
  }
  return paths;
}

/**
 * Read explicit `title` and source `projectId` from already-extracted staged
 * `chat.json` files for the requested chat session keys. Returns an empty map
 * when staging is absent, invalid or unreadable. Never mutates disk or DB.
 */
export async function readStagedChatMetaForImport(
  importId: string,
  chatIds: readonly string[],
  options: { maxChatBytes?: number; maxManifestBytes?: number } = {},
): Promise<Map<string, StagedChatMeta>> {
  const result = new Map<string, StagedChatMeta>();
  if (chatIds.length === 0) {
    return result;
  }
  let stagingDir: string;
  try {
    stagingDir = importStagingPath(importId);
  } catch {
    return result;
  }
  const extractDir = join(stagingDir, EXTRACTED_DIRNAME);
  if (!(await isRealDirectory(stagingDir)) || !(await isRealDirectory(extractDir))) {
    return result;
  }
  const maxChatBytes = options.maxChatBytes ?? MAX_STAGED_CHAT_JSON_BYTES;
  const maxManifestBytes = options.maxManifestBytes ?? MAX_STAGED_MANIFEST_BYTES;
  const chatPaths = await readStagedChatPaths(stagingDir, maxManifestBytes);
  if (chatPaths.size === 0) {
    return result;
  }
  const seen = new Set<string>();
  for (const chatId of chatIds) {
    if (seen.has(chatId)) {
      continue;
    }
    seen.add(chatId);
    await yieldTurnIfDue();
    const relPath = chatPaths.get(chatId);
    if (!relPath) {
      continue;
    }
    const record = readJsonObject(await readBoundedRegularFileUnderRoot(extractDir, relPath, maxChatBytes));
    if (!record) {
      continue;
    }
    if (typeof record.sessionKey === "string" && record.sessionKey !== chatId) {
      continue;
    }
    const chatTitle = typeof record.title === "string" && record.title.trim().length > 0 ? record.title : null;
    const projectId =
      typeof record.projectId === "string" && record.projectId.trim().length > 0 ? record.projectId.trim() : undefined;
    result.set(chatId, {
      chatTitle,
      ...(projectId ? { projectId } : {}),
    });
  }
  return result;
}

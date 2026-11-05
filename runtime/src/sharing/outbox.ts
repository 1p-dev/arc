/**
 * A send's snapshot, held only for the life of its transfer (private-repo/1p/shared-
 * documents D15 as amended, lanes/files-and-wake.md L4).
 *
 * A send copies the document once into `state/sharing/outbox/<sendTag>/snapshot`,
 * hashing as it goes, and every recipient's set of that send serves that one
 * immutable file, so a later edit of the copy never fails a set
 * `content_changed`. The snapshot goes when every set of its send is terminal,
 * and a restart removes any snapshot no active set names. Nothing is kept,
 * pruned or restored: this is a transport buffer, not a version store.
 *
 * The tree is the gateway's alone: `infra/agent-protected-path.ts` protects the
 * whole `state/sharing` tree from the agent's file tools (finding 15), the root
 * and its staging folder are 0700, a tag is 16 hex before any path is built,
 * and a link anywhere under the root is never followed: the root and each send
 * folder are checked with `lstat` before use, and the snapshot is opened with
 * no-follow through `openFileWithinRoot`.
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { playerOneStatePath } from "../canon/paths.js";
import { SafeOpenError, openFileWithinRoot } from "../infra/fs-safe.js";
import { reserveStorage } from "../infra/storage-admission.js";
import { SHARE_DOCUMENT_MAX_BYTES } from "./types.js";

const TAG = /^[a-f0-9]{16}$/;
const STAGING = ".staging";
const SNAPSHOT = "snapshot";
const CHUNK_BYTES = 1024 * 1024;
/** A staging file older than this belongs to no snapshot still being written. */
const STALE_STAGING_MS = 60 * 60 * 1000;

export type OutboxRefusal = "unsafe_tag" | "too_large" | "storage_refused" | "exists" | "unavailable";

export function resolveShareOutboxRoot(): string {
  return playerOneStatePath("sharing", "outbox");
}

export function isOutboxTag(tag: unknown): tag is string {
  return typeof tag === "string" && TAG.test(tag);
}

async function isPlainDirectory(target: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(target);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Make the root and its staging folder, private, and refuse either when it is a link. */
async function ensurePrivateDirectory(target: string): Promise<boolean> {
  await fs.mkdir(target, { recursive: true, mode: 0o700 });
  if (!(await isPlainDirectory(target))) {
    return false;
  }
  await fs.chmod(target, 0o700);
  return true;
}

/**
 * Copy an open source into a new snapshot. The source is read through the
 * handle the caller opened under its own checks; this never opens a path.
 */
export async function snapshotForSend(params: {
  source: FileHandle;
  sendTag: string;
  maxBytes?: number;
  root?: string;
}): Promise<{ ok: true; sha256: string; size: number } | { ok: false; reason: OutboxRefusal }> {
  if (!isOutboxTag(params.sendTag)) {
    return { ok: false, reason: "unsafe_tag" };
  }
  const maxBytes = params.maxBytes ?? SHARE_DOCUMENT_MAX_BYTES;
  const root = params.root ?? resolveShareOutboxRoot();
  const staging = path.join(root, STAGING);
  if (!(await ensurePrivateDirectory(root)) || !(await ensurePrivateDirectory(staging))) {
    return { ok: false, reason: "unavailable" };
  }
  const declared = (await params.source.stat()).size;
  if (declared > maxBytes) {
    return { ok: false, reason: "too_large" };
  }
  const admitted = await reserveStorage({ demands: [{ path: root, peakBytes: declared, label: "a send's snapshot" }] });
  if (!admitted.ok) {
    return { ok: false, reason: "storage_refused" };
  }
  const stagingPath = path.join(staging, randomBytes(12).toString("hex"));
  let written = 0;
  const hash = createHash("sha256");
  try {
    const out = await fs.open(stagingPath, "wx", 0o600);
    try {
      const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
      for (;;) {
        const { bytesRead } = await params.source.read(buffer, 0, CHUNK_BYTES, written);
        if (bytesRead === 0) {
          break;
        }
        written += bytesRead;
        if (written > maxBytes) {
          // The file grew while it was read: the cap holds on what was read, not on what was declared.
          return { ok: false, reason: "too_large" };
        }
        hash.update(buffer.subarray(0, bytesRead));
        await out.write(buffer, 0, bytesRead);
      }
      await out.sync();
    } finally {
      await out.close().catch(() => {});
    }
    const folder = path.join(root, params.sendTag);
    try {
      await fs.mkdir(folder, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return { ok: false, reason: "exists" };
      }
      throw error;
    }
    await fs.rename(stagingPath, path.join(folder, SNAPSHOT));
    return { ok: true, sha256: hash.digest("hex"), size: written };
  } finally {
    admitted.reservation.release();
    await fs.rm(stagingPath, { force: true }).catch(() => {});
  }
}

/** Open a snapshot read-only, or null when there is none or anything on its path is a link. */
export async function openOutboxSnapshot(
  sendTag: string,
  options: { root?: string } = {},
): Promise<{ handle: FileHandle; size: number } | null> {
  if (!isOutboxTag(sendTag)) {
    return null;
  }
  const root = options.root ?? resolveShareOutboxRoot();
  if (!(await isPlainDirectory(root)) || !(await isPlainDirectory(path.join(root, sendTag)))) {
    return null;
  }
  try {
    const opened = await openFileWithinRoot({
      rootDir: root,
      relativePath: `${sendTag}/${SNAPSHOT}`,
      rejectHardlinks: true,
    });
    return { handle: opened.handle, size: opened.stat.size };
  } catch (error) {
    if (error instanceof SafeOpenError) {
      return null;
    }
    throw error;
  }
}

/** A snapshot's bytes, for a diff the sender ships (L14); null past `maxBytes` or when it cannot be read. */
export async function readOutboxSnapshot(
  sendTag: string,
  maxBytes: number,
  options: { root?: string } = {},
): Promise<Buffer | null> {
  const opened = await openOutboxSnapshot(sendTag, options);
  if (!opened) {
    return null;
  }
  try {
    return opened.size > maxBytes ? null : await opened.handle.readFile();
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

/** Remove one send's snapshot. A link at the send folder is removed as a link, never followed. */
export async function releaseOutboxSnapshot(sendTag: string, options: { root?: string } = {}): Promise<void> {
  if (!isOutboxTag(sendTag)) {
    return;
  }
  const root = options.root ?? resolveShareOutboxRoot();
  if (!(await isPlainDirectory(root))) {
    return;
  }
  await fs.rm(path.join(root, sendTag), { recursive: true, force: true });
}

/**
 * Remove every snapshot no live send names, anything under the root that is
 * not a snapshot folder, and staging files nobody is still writing.
 */
export async function sweepOutbox(
  liveSendTags: ReadonlySet<string>,
  options: { root?: string; now?: number } = {},
): Promise<{ removed: number }> {
  const root = options.root ?? resolveShareOutboxRoot();
  if (!(await isPlainDirectory(root))) {
    return { removed: 0 };
  }
  const now = options.now ?? Date.now();
  let removed = 0;
  for (const name of await fs.readdir(root)) {
    if (name === STAGING) {
      removed += await sweepStaging(path.join(root, STAGING), now);
      continue;
    }
    if (isOutboxTag(name) && liveSendTags.has(name)) {
      continue;
    }
    await fs.rm(path.join(root, name), { recursive: true, force: true });
    removed += 1;
  }
  return { removed };
}

async function sweepStaging(staging: string, now: number): Promise<number> {
  if (!(await isPlainDirectory(staging))) {
    await fs.rm(staging, { recursive: true, force: true });
    return 1;
  }
  let removed = 0;
  for (const name of await fs.readdir(staging)) {
    const target = path.join(staging, name);
    try {
      const stat = await fs.lstat(target);
      if (stat.isFile() && !stat.isSymbolicLink() && now - stat.mtimeMs < STALE_STAGING_MS) {
        continue;
      }
    } catch {
      continue;
    }
    await fs.rm(target, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

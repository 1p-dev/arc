import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

/**
 * What git knows about the files under a delete target, read straight from the
 * repository's index file, never by running git.
 *
 * Running `git status` here would run code the repository chooses: a work
 * tree's own `.git/config` can name an fsmonitor hook or a clean filter that
 * `git status` executes, and an agent can write that config in its workspace.
 * Under Conservative that would run a program nobody approved. So the gate
 * reads the index (format version 2, 3 or 4) itself and compares each file's
 * size and modification second with what the index recorded, which is what
 * git's own stat check does before it hashes anything.
 */

export type GitIndexEntry = { size: number; mtimeSeconds: number };

export type GitWorkTree = {
  /** The work tree's top folder. */
  root: string;
  /** Tracked files under the prefix asked for, by path relative to `root`. */
  entries: Map<string, GitIndexEntry>;
};

/** Larger indexes are not read; the facts then say git's state is unknown. */
export const MAX_GIT_INDEX_BYTES = 32 * 1024 * 1024;
/** No real path is longer (PATH_MAX); a longer name means a damaged or hostile index. */
const MAX_INDEX_NAME_BYTES = 4096;
/** Entries parsed between two checks of the deadline and two yields to the event loop. */
const ENTRIES_PER_SLICE = 2048;

/** The repository folder a `.git` entry names: itself, or the `gitdir:` a worktree or submodule file points to. */
async function resolveGitDir(dotGit: string): Promise<string | null> {
  const stat = await fs.lstat(dotGit).catch(() => null);
  if (!stat) {
    return null;
  }
  if (stat.isDirectory()) {
    return dotGit;
  }
  if (!stat.isFile() || stat.size > 4096) {
    return null;
  }
  const text = await fs.readFile(dotGit, "utf8").catch(() => "");
  const match = /^gitdir:\s*(.+)$/mu.exec(text);
  return match ? path.resolve(path.dirname(dotGit), match[1].trim()) : null;
}

/** The nearest folder at or above `start` that holds a `.git`, with the repository folder it names. */
export async function findGitWorkTree(start: string): Promise<{ root: string; gitDir: string } | null> {
  let current = path.resolve(start);
  for (;;) {
    const gitDir = await resolveGitDir(path.join(current, ".git"));
    if (gitDir) {
      return { root: current, gitDir };
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/** A worktree's index lives in its own folder, its config in the shared one (`commondir`). */
async function hashLength(gitDir: string): Promise<number> {
  const common = await fs
    .readFile(path.join(gitDir, "commondir"), "utf8")
    .then((text) => path.resolve(gitDir, text.trim()))
    .catch(() => gitDir);
  const config = await fs.readFile(path.join(common, "config"), "utf8").catch(() => "");
  return /objectformat\s*=\s*sha256/iu.test(config) ? 32 : 20;
}

function readVarint(buffer: Buffer, start: number): { value: number; next: number } | null {
  // Git's offset varint (index v4): each continuation adds one before shifting.
  // Three bytes already exceed any name length allowed here.
  let at = start;
  let byte = buffer[at] ?? 0;
  let value = byte & 0x7f;
  at += 1;
  while (byte & 0x80) {
    if (at - start >= 3) {
      return null;
    }
    byte = buffer[at] ?? 0;
    value = (value + 1) * 128 + (byte & 0x7f);
    at += 1;
  }
  return { value, next: at };
}

export type GitIndexRead = { ok: true; entries: Map<string, GitIndexEntry> } | { ok: false; reason: string };

/**
 * Parse an index buffer and keep the entries under `prefix` (relative to the
 * work tree, "" for all). A split or sparse index lists only part of the
 * tree, so it is reported as unreadable rather than half read.
 *
 * Bounded, because the index sits in an agent-writable work tree and the parse
 * runs on the gateway's event loop (security review, 2026-10-20): a name may
 * not pass 4 KiB, so a damaged version 4 index cannot grow its names without
 * end; the parse yields every few thousand entries; and it stops, unknown,
 * once `signal` (the facts' deadline, `infra/timeout.ts`) has fired.
 */
export async function parseGitIndex(
  buffer: Buffer,
  prefix: string,
  hashBytes: number,
  signal?: AbortSignal,
): Promise<GitIndexRead> {
  if (buffer.length < 12 || buffer.toString("latin1", 0, 4) !== "DIRC") {
    return { ok: false, reason: "the index file is not one git wrote" };
  }
  const version = buffer.readUInt32BE(4);
  if (version < 2 || version > 4) {
    return { ok: false, reason: `index version ${version} is not one this reads` };
  }
  const count = buffer.readUInt32BE(8);
  const entries = new Map<string, GitIndexEntry>();
  const under = prefix === "" ? "" : `${prefix}/`;
  // Each entry takes at least the fixed fields and one name byte.
  if (count > (buffer.length - 12) / (40 + hashBytes + 3)) {
    return { ok: false, reason: "the index file is shorter than the entries it claims" };
  }
  let at = 12;
  let previous = "";
  for (let index = 0; index < count; index += 1) {
    if (index % ENTRIES_PER_SLICE === 0) {
      if (signal?.aborted) {
        return { ok: false, reason: "the index took too long to read" };
      }
      if (index > 0) {
        await yieldToEventLoop();
      }
    }
    const start = at;
    if (at + 40 + hashBytes + 2 > buffer.length) {
      return { ok: false, reason: "the index file ends early" };
    }
    const mtimeSeconds = buffer.readUInt32BE(at + 8);
    const mode = buffer.readUInt32BE(at + 24);
    const size = buffer.readUInt32BE(at + 36);
    at += 40 + hashBytes;
    const flags = buffer.readUInt16BE(at);
    at += 2;
    if (version >= 3 && flags & 0x4000) {
      at += 2;
    }
    let name: string;
    if (version === 4) {
      const strip = readVarint(buffer, at);
      if (!strip || strip.value > previous.length) {
        return { ok: false, reason: "the index file is damaged" };
      }
      at = strip.next;
      const end = buffer.indexOf(0, at);
      if (end < 0 || end - at > MAX_INDEX_NAME_BYTES) {
        return { ok: false, reason: end < 0 ? "the index file ends early" : "a name in the index is too long" };
      }
      name = previous.slice(0, previous.length - strip.value) + buffer.toString("utf8", at, end);
      if (name.length > MAX_INDEX_NAME_BYTES) {
        return { ok: false, reason: "a name in the index is too long" };
      }
      at = end + 1;
    } else {
      const end = buffer.indexOf(0, at);
      if (end < 0 || end - at > MAX_INDEX_NAME_BYTES) {
        return { ok: false, reason: end < 0 ? "the index file ends early" : "a name in the index is too long" };
      }
      name = buffer.toString("utf8", at, end);
      // Entries are padded with NULs to a multiple of eight bytes.
      at = start + Math.ceil((end + 1 - start) / 8) * 8;
    }
    previous = name;
    if ((mode & 0o170000) === 0o040000) {
      return { ok: false, reason: "a sparse index lists folders, not files" };
    }
    // Stage 0 only: a conflicted path has several entries, one is enough. A
    // submodule (a gitlink) is a folder with its own repository, not a file.
    if (
      (flags & 0x3000) === 0 &&
      (mode & 0o170000) !== 0o160000 &&
      (prefix === "" || name === prefix || name.startsWith(under))
    ) {
      entries.set(name, { size, mtimeSeconds });
    }
  }
  // Extensions follow the entries; a split index keeps most entries elsewhere.
  while (at + 8 <= buffer.length - hashBytes) {
    const signature = buffer.toString("latin1", at, at + 4);
    const length = buffer.readUInt32BE(at + 4);
    if (signature === "link") {
      return { ok: false, reason: "a split index keeps its entries in another file" };
    }
    at += 8 + length;
  }
  return { ok: true, entries };
}

/** At most `limit` bytes of a regular file, or null when it is larger or not a regular file. */
async function readBounded(file: string, limit: number): Promise<Buffer | null | "absent"> {
  const handle = await fs.open(file, "r").catch(() => null);
  if (!handle) {
    return "absent";
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) {
      return null;
    }
    // Read one byte past the limit, so a file that grew since the stat is caught.
    const buffer = Buffer.alloc(Math.min(stat.size, limit) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead > limit ? null : buffer.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Read the index of the work tree that holds `target`, keeping the entries under it. */
export async function readGitWorkTree(
  target: string,
  signal?: AbortSignal,
): Promise<{ ok: true; tree: GitWorkTree } | { ok: false; root?: string; reason: string } | null> {
  const found = await findGitWorkTree(target);
  if (!found) {
    return null;
  }
  const buffer = await readBounded(path.join(found.gitDir, "index"), MAX_GIT_INDEX_BYTES);
  if (buffer === "absent") {
    // A repository with nothing staged yet: every file is untracked.
    return { ok: true, tree: { root: found.root, entries: new Map() } };
  }
  if (buffer === null) {
    return { ok: false, root: found.root, reason: "the index is too large to read here" };
  }
  const relative = path.relative(found.root, target);
  const prefix = relative === "" ? "" : relative.split(path.sep).join("/");
  const parsed = await parseGitIndex(buffer, prefix, await hashLength(found.gitDir), signal);
  return parsed.ok
    ? { ok: true, tree: { root: found.root, entries: parsed.entries } }
    : { ok: false, root: found.root, reason: parsed.reason };
}

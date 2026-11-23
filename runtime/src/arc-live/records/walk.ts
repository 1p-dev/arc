/**
 * The file side of `arc.records.list`: find the record repo's checkout inside
 * a workspace and read its record files, through held folders only.
 *
 * Every folder is opened through the folder above it without following a link
 * and proven to be the folder just looked at (`TreeFolder`, the pinned walk of
 * `workspaces/pinned-tree-*.ts`), and every file is looked at with `lstat`,
 * opened without following a link and proven to be the inode looked at. So a
 * link anywhere inside the workspace is never followed, a file swapped for a
 * link after the look refuses, and a hard link (a second name for a file that
 * may be outside) is skipped, as the workspace reads skip one. Nothing here
 * writes.
 *
 * Read are only `.git/config`, `.git/HEAD`, the ref HEAD names (loose or in
 * `packed-refs`), and `<division>/tasks/T-*.md` and `<division>/decisions/D-*.md`,
 * each at most `RECORD_FILE_MAX_BYTES`.
 */

import type { Stats } from "node:fs";
import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { look, TREE_CHANGED } from "../../workspaces/pinned-tree-folders.js";
import {
  type OwnerRepo,
  originUrlOfConfig,
  readHead,
  remoteOwnerRepo,
  sameRepository,
  shaInPackedRefs,
  shaOfRefFile,
} from "./git-facts.js";
import { type RecordKind, recordIdOfFile } from "./parse.js";

/** A record file larger than this is left out, so one file cannot fill the gateway's memory. */
export const RECORD_FILE_MAX_BYTES = 256 * 1024;
/** At most this many record files are read from one checkout; the rest are left out and `truncated` says so. */
export const RECORD_FILES_MAX = 20_000;
/** At most this many bytes of record text are read from one checkout, whatever the file count; then `truncated`. */
export const RECORD_BYTES_MAX = 64 * 1024 * 1024;
/** How deep under a workspace a checkout is looked for (`arc/arc-repos/arc-arc` is 3). */
export const CHECKOUT_SEARCH_DEPTH = 4;
/** How many folders the search looks into before it gives up. */
export const CHECKOUT_SEARCH_FOLDERS = 2_000;
const GIT_FILE_MAX_BYTES = 1024 * 1024;

const RECORD_FOLDERS: ReadonlyArray<{ folder: string; kind: RecordKind }> = [
  { folder: "tasks", kind: "task" },
  { folder: "decisions", kind: "decision" },
];
const SKIPPED_FOLDERS = new Set(["node_modules"]);

const enc = (name: string) => Buffer.from(name);

/** A listed name as text, or null when it is not valid UTF-8 (such a name is no record's). */
function nameText(name: Buffer): string | null {
  const text = name.toString("utf8");
  return Buffer.from(text).equals(name) ? text : null;
}

/** A regular file of one name only, not a link, at most `max` bytes: its bytes, or null. */
export async function readPlainFile(folder: TreeFolder, name: string, max: number): Promise<Buffer | null> {
  const seen = await look(folder, enc(name));
  if (!seen || !seen.isFile() || seen.nlink > 1 || seen.size > max) {
    return null;
  }
  const { handle, stats } = await folder.openFile(enc(name), seen);
  try {
    if (stats.nlink > 1 || stats.size > max) {
      return null;
    }
    const buffer = Buffer.alloc(stats.size);
    const { bytesRead } = await handle.read(buffer, 0, stats.size, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** The folder `name` in `folder`, held, or null when it is not a folder (a link to one included). */
async function openSubfolder(folder: TreeFolder, name: string, seen?: Stats | null): Promise<TreeFolder | null> {
  const stat = seen === undefined ? await look(folder, enc(name)) : seen;
  return stat?.isDirectory() ? await folder.open(enc(name), stat) : null;
}

/** Errors that mean "this folder cannot be read as it is", where the walk skips the folder rather than failing. */
const SKIPPABLE = new Set(["EACCES", "EPERM", "ENOTDIR", "ELOOP"]);

function skippable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (error as Error | undefined)?.message === TREE_CHANGED || (code !== undefined && SKIPPABLE.has(code));
}

/** `openSubfolder`, with a folder that cannot be opened (no permission, or changed under the walk) as none. */
async function openSubfolderOrSkip(folder: TreeFolder, name: string): Promise<TreeFolder | null> {
  try {
    return await openSubfolder(folder, name);
  } catch (error) {
    if (skippable(error)) {
      return null;
    }
    throw error;
  }
}

async function withSubfolder<T>(
  folder: TreeFolder,
  name: string,
  use: (sub: TreeFolder) => Promise<T>,
): Promise<T | null> {
  const sub = await openSubfolderOrSkip(folder, name);
  if (!sub) {
    return null;
  }
  try {
    return await use(sub);
  } finally {
    await sub.close();
  }
}

async function readText(folder: TreeFolder, name: string, max = GIT_FILE_MAX_BYTES): Promise<string | null> {
  return (await readPlainFile(folder, name, max))?.toString("utf8") ?? null;
}

/** The sha `ref` (`refs/heads/...`) has in the `.git` folder `git`: its loose file, else `packed-refs`. */
async function shaOfRef(git: TreeFolder, ref: string): Promise<string | null> {
  const parts = ref.split("/");
  const readLoose = async (folder: TreeFolder, rest: string[]): Promise<string | null> => {
    if (rest.length === 1) {
      const text = await readText(folder, rest[0]);
      return text === null ? null : shaOfRefFile(text);
    }
    return await withSubfolder(folder, rest[0], (sub) => readLoose(sub, rest.slice(1)));
  };
  const loose = await readLoose(git, parts);
  if (loose) {
    return loose;
  }
  const packed = await readText(git, "packed-refs");
  return packed === null ? null : shaInPackedRefs(packed, ref);
}

export type CheckoutFacts = { origin: OwnerRepo; head: string | null };

/** The origin and HEAD of the checkout `folder`, when it holds a `.git` folder (not a link, not a gitdir file). */
export async function readCheckoutFacts(folder: TreeFolder): Promise<CheckoutFacts | null> {
  return await withSubfolder(folder, ".git", async (git) => {
    const config = await readText(git, "config");
    const url = config === null ? null : originUrlOfConfig(config);
    const origin = url === null ? null : remoteOwnerRepo(url);
    if (!origin) {
      return null;
    }
    const headText = await readText(git, "HEAD");
    const head = headText === null ? null : readHead(headText);
    const sha = !head ? null : "sha" in head ? head.sha : await shaOfRef(git, head.ref);
    return { origin, head: sha };
  });
}

export type FoundCheckout<R extends OwnerRepo> = {
  folder: TreeFolder;
  /** The checkout's path, built from `rootPath` and the names the walk opened (none of them a link). */
  path: string;
  facts: CheckoutFacts;
  wanted: R;
};

/**
 * Looks under `root` (a workspace, held) for a checkout whose origin is one of
 * `wanted`, depth first and in name order, never through a link. The folder
 * found is held and the caller closes it; null when there is none.
 */
export async function findCheckout<R extends OwnerRepo>(
  root: TreeFolder,
  wanted: readonly R[],
  rootPath: string,
): Promise<FoundCheckout<R> | null> {
  if (wanted.length === 0) {
    return null;
  }
  let budget = CHECKOUT_SEARCH_FOLDERS;
  const search = async (folder: TreeFolder, at: string, depth: number): Promise<FoundCheckout<R> | null> => {
    budget -= 1;
    const facts = await readCheckoutFacts(folder);
    const match = facts ? wanted.find((repo) => sameRepository(repo, facts.origin)) : undefined;
    if (facts && match) {
      return { folder, path: at, facts, wanted: match };
    }
    if (depth >= CHECKOUT_SEARCH_DEPTH) {
      return null;
    }
    const names = (await folder.list())
      .map(nameText)
      .filter((name): name is string => name !== null && !name.startsWith(".") && !SKIPPED_FOLDERS.has(name))
      .toSorted();
    for (const name of names) {
      if (budget <= 0) {
        return null;
      }
      const sub = await openSubfolderOrSkip(folder, name);
      if (!sub) {
        continue;
      }
      let found: FoundCheckout<R> | null = null;
      try {
        found = await search(sub, `${at}/${name}`, depth + 1);
      } finally {
        // The folder found stays held for the caller; every folder on the way to it is closed.
        if (found?.folder !== sub) {
          await sub.close();
        }
      }
      if (found) {
        return found;
      }
    }
    return null;
  };
  return await search(root, rootPath, 0);
}

export type RecordFile = { kind: RecordKind; division: string; name: string; file: string; text: string };

/**
 * Hands each record file of the checkout `repo` to `onFile` as it is read
 * (`<division>/tasks/T-*.md` and `<division>/decisions/D-*.md`), so only what
 * the caller keeps of a file stays in memory. Stops at `RECORD_FILES_MAX`
 * files or `RECORD_BYTES_MAX` bytes and answers `truncated`.
 */
export async function readRecordFiles(
  repo: TreeFolder,
  onFile: (file: RecordFile) => void,
): Promise<{ files: number; truncated: boolean }> {
  let files = 0;
  let bytes = 0;
  let truncated = false;
  const divisions = (await repo.list())
    .map(nameText)
    .filter((name): name is string => name !== null && !name.startsWith("."))
    .toSorted();
  for (const division of divisions) {
    if (truncated) {
      break;
    }
    await withSubfolder(repo, division, async (folder) => {
      for (const { folder: kindFolder, kind } of RECORD_FOLDERS) {
        await withSubfolder(folder, kindFolder, async (records) => {
          const names = (await records.list())
            .map(nameText)
            .filter((name): name is string => name !== null && recordIdOfFile(kind, name) !== null)
            .toSorted();
          for (const name of names) {
            if (files >= RECORD_FILES_MAX || bytes >= RECORD_BYTES_MAX) {
              truncated = true;
              return;
            }
            const text = await readSkippingSwaps(records, name);
            if (text !== null) {
              files += 1;
              bytes += text.length;
              onFile({ kind, division, name, file: `${division}/${kindFolder}/${name}`, text });
            }
          }
        });
      }
    });
  }
  return { files, truncated };
}

/** A record file's text, or null when it is not a plain file or was swapped for something else while it was read. */
async function readSkippingSwaps(folder: TreeFolder, name: string): Promise<string | null> {
  try {
    return (await readPlainFile(folder, name, RECORD_FILE_MAX_BYTES))?.toString("utf8") ?? null;
  } catch (error) {
    if ((error as Error | undefined)?.message === TREE_CHANGED) {
      return null;
    }
    throw error;
  }
}

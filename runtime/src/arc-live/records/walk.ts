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
 * each at most its cap (`git-files.ts`, `RECORD_FILE_MAX_BYTES`). The search
 * for the checkout has a budget of folders and bytes (`SearchBudget`), since
 * every folder of a workspace can hold a file an agent wrote.
 */

import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { type Candidate, chooseCheckout } from "./checkout-choice.js";
import { nameText, openSubfolderOrSkip, readPlain, withSubfolder } from "./folders.js";
import { type OwnerRepo, sameRepository } from "./git-facts.js";
import { type ByteBudget, type HeadFacts, NO_HEAD, readHeadFacts, readOrigin } from "./git-files.js";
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
/** How many bytes of git files the search reads before it gives up. */
export const CHECKOUT_SEARCH_BYTES = 4 * 1024 * 1024;
/** How many matching checkouts the search holds open to choose between. */
export const CHECKOUT_CANDIDATES_MAX = 8;

/** A record folder's name is plain: no space, control or bidi character, and nothing an object holds already. */
const DIVISION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const RECORD_FOLDERS: ReadonlyArray<{ folder: string; kind: RecordKind }> = [
  { folder: "tasks", kind: "task" },
  { folder: "decisions", kind: "decision" },
];
const SKIPPED_FOLDERS = new Set(["node_modules"]);

/** What a search may still spend. `exhausted` is set when it stopped with folders left unlooked at. */
export type SearchBudget = ByteBudget & { folders: number; exhausted: boolean };

export function freshSearchBudget(): SearchBudget {
  return { folders: CHECKOUT_SEARCH_FOLDERS, bytes: CHECKOUT_SEARCH_BYTES, exhausted: false };
}

export type CheckoutFacts = HeadFacts & { origin: OwnerRepo };

/**
 * The origin and HEAD of the checkout `folder`, when it holds a `.git` folder (not a link, not a gitdir file) whose
 * config names a GitHub origin. HEAD and its ref are read only when `wants` accepts the origin, since a workspace can
 * hold many other checkouts and each has a `packed-refs` as long as its tags.
 */
export async function readCheckoutFacts(
  folder: TreeFolder,
  budget?: ByteBudget,
  wants: (origin: OwnerRepo) => boolean = () => true,
): Promise<CheckoutFacts | null> {
  return await withSubfolder(folder, ".git", async (git) => {
    const origin = await readOrigin(git, budget);
    if (!origin) {
      return null;
    }
    return { origin, ...(wants(origin) ? await readHeadFacts(git, budget) : NO_HEAD) };
  });
}

/** What the memory space says of the repository: its owner and name, and the branch Fold indexes. */
export type WantedRepo = OwnerRepo & { branch?: string | null };

export type FoundCheckout<R extends WantedRepo> = Candidate & {
  folder: TreeFolder;
  /** The checkout's path, built from `rootPath` and the names the walk opened (none of them a link). */
  path: string;
  /** The folder names from the root to the checkout, to open it directly next time. */
  segments: readonly string[];
  facts: CheckoutFacts;
  wanted: R;
};

export type FindOptions = {
  budget?: SearchBudget;
  /** Where the checkout was found lately (`FoundCheckout.segments`): tried before any search. */
  hint?: readonly string[];
};

/** The folder at `segments` under `root`, held (`root` itself for none), or null when a step cannot be opened. */
async function openAlong(root: TreeFolder, segments: readonly string[]): Promise<TreeFolder | null> {
  let folder = root;
  for (const name of segments) {
    const sub = await openSubfolderOrSkip(folder, name);
    if (folder !== root) {
      await folder.close();
    }
    if (!sub) {
      return null;
    }
    folder = sub;
  }
  return folder;
}

/**
 * Looks under `root` (a workspace, held) for checkouts whose GitHub origin is one of `wanted`, depth first and in
 * name order, never through a link, within the budget, and answers the one `chooseCheckout` prefers: on the memory
 * space's branch, else touched most lately. A `hint` is tried first and, when it still is a checkout of one of
 * `wanted`, answered without a search. The folder found is held and the caller closes it (unless it is `root`);
 * null when there is none, and then `budget.exhausted` says whether the search ran out before it had looked everywhere.
 */
export async function findCheckout<R extends WantedRepo>(
  root: TreeFolder,
  wanted: readonly R[],
  rootPath: string,
  options: FindOptions = {},
): Promise<FoundCheckout<R> | null> {
  if (wanted.length === 0) {
    return null;
  }
  const budget = options.budget ?? freshSearchBudget();
  const matchOf = (origin: OwnerRepo) => wanted.find((repo) => sameRepository(repo, origin));
  const wants = (origin: OwnerRepo) => matchOf(origin) !== undefined;
  const pathOf = (segments: readonly string[]) => [rootPath, ...segments].join("/");
  const found: Array<FoundCheckout<R>> = [];

  const consider = async (folder: TreeFolder, segments: readonly string[]): Promise<boolean> => {
    const facts = await readCheckoutFacts(folder, budget, wants);
    const match = facts ? matchOf(facts.origin) : undefined;
    if (!facts || !match || found.length >= CHECKOUT_CANDIDATES_MAX) {
      return false;
    }
    found.push({ folder, path: pathOf(segments), segments, facts, wanted: match });
    return true;
  };

  if (options.hint) {
    const folder = await openAlong(root, options.hint);
    let kept = false;
    try {
      kept = folder !== null && (await consider(folder, options.hint));
    } finally {
      if (folder && folder !== root && !kept) {
        await folder.close();
      }
    }
    if (kept) {
      return found[0] ?? null;
    }
  }

  const search = async (folder: TreeFolder, segments: readonly string[]): Promise<boolean> => {
    budget.folders -= 1;
    if (await consider(folder, segments)) {
      return true;
    }
    if (segments.length >= CHECKOUT_SEARCH_DEPTH) {
      return false;
    }
    const names = (await folder.list())
      .map(nameText)
      .filter((name): name is string => name !== null && !name.startsWith(".") && !SKIPPED_FOLDERS.has(name))
      .toSorted();
    for (const name of names) {
      if (budget.folders <= 0 || budget.bytes <= 0) {
        budget.exhausted = true;
        return false;
      }
      const sub = await openSubfolderOrSkip(folder, name);
      if (!sub) {
        continue;
      }
      let kept = false;
      try {
        kept = await search(sub, [...segments, name]);
      } finally {
        // A folder kept as a candidate stays held for the caller; every other folder on the way is closed.
        if (!kept) {
          await sub.close();
        }
      }
    }
    return false;
  };
  await search(root, []);
  const best = chooseCheckout(found);
  for (const candidate of found) {
    if (candidate !== best && candidate.folder !== root) {
      await candidate.folder.close();
    }
  }
  return best;
}

export type RecordFile = { kind: RecordKind; division: string; name: string; file: string; text: string };

/**
 * Hands each record file of the checkout `repo` to `onFile` as it is read
 * (`<division>/tasks/T-*.md` and `<division>/decisions/D-*.md`), so only what
 * the caller keeps of a file stays in memory. Answers `truncated` when the
 * list may be missing a record: it stopped at `RECORD_FILES_MAX` files or
 * `RECORD_BYTES_MAX` bytes, or left out a file that was over the cap, had a
 * second name or was swapped under the read. A division folder whose name is
 * not plain (`DIVISION_NAME`) is not a division.
 */
export async function readRecordFiles(
  repo: TreeFolder,
  onFile: (file: RecordFile) => void,
): Promise<{ files: number; truncated: boolean }> {
  let files = 0;
  let bytes = 0;
  let truncated = false;
  let full = false;
  const divisions = (await repo.list())
    .map(nameText)
    .filter((name): name is string => name !== null && DIVISION_NAME.test(name) && !(name in Object.prototype))
    .toSorted();
  for (const division of divisions) {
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
              full = true;
              return;
            }
            const read = await readPlain(records, name, RECORD_FILE_MAX_BYTES);
            if (read.kind === "left-out") {
              truncated = true;
            } else if (read.kind === "text") {
              files += 1;
              bytes += read.bytes.length;
              const file = `${division}/${kindFolder}/${name}`;
              onFile({ kind, division, name, file, text: read.bytes.toString("utf8") });
            }
          }
        });
        if (full) {
          return;
        }
      }
    });
    if (full) {
      break;
    }
  }
  return { files, truncated };
}

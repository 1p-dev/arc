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

import type { Stats } from "node:fs";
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
/** How deep under a workspace a checkout is looked for (`arc/arc-repos/example-plan-repo` is 3). */
export const CHECKOUT_SEARCH_DEPTH = 4;
/** How many folders the search looks into before it gives up. */
export const CHECKOUT_SEARCH_FOLDERS = 2_000;
/** How many bytes of git files the search reads before it gives up. */
export const CHECKOUT_SEARCH_BYTES = 4 * 1024 * 1024;
/** How many matching checkouts the search holds open to choose between. */
export const CHECKOUT_CANDIDATES_MAX = 8;
/**
 * How many names of one folder are looked at: a folder an agent filled with millions of names is listed by the
 * system whole, but only this many are decoded, filtered and sorted, and the answer says the rest was left out.
 */
export const LIST_NAMES_MAX = 50_000;

/**
 * A record folder's name is plain: no space, control or bidi character, and nothing an object holds already.
 * Anchored, one character class of at most 80: linear, and a folder name is at most 255 bytes anyway.
 */
export const DIVISION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const RECORD_FOLDERS: ReadonlyArray<{ folder: string; kind: RecordKind }> = [
  { folder: "tasks", kind: "task" },
  { folder: "decisions", kind: "decision" },
];
const SKIPPED_FOLDERS = new Set(["node_modules"]);
/** The top folders that are the arc's own record folders, never a division (`decisions/`). */
const ROOT_RECORD_FOLDERS = new Set(["decisions", "tasks"]);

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

/** The plain names in `folder` that `keep` accepts, in name order, and whether the folder held more than `LIST_NAMES_MAX`. */
async function namesIn(
  folder: TreeFolder,
  keep: (name: string) => boolean,
): Promise<{ names: string[]; capped: boolean }> {
  const listed = await folder.list();
  const capped = listed.length > LIST_NAMES_MAX;
  const names = (capped ? listed.slice(0, LIST_NAMES_MAX) : listed)
    .map(nameText)
    .filter((name): name is string => name !== null && keep(name))
    .toSorted();
  return { names, capped };
}

export type FoundCheckout<R extends WantedRepo> = Candidate & {
  folder: TreeFolder;
  /** Whether the checkout was opened from the `hint` rather than found by a search. */
  viaHint: boolean;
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
  /** Called for every GitHub checkout seen during a search, so sibling repos reuse the same scan. */
  onOrigin?: (origin: OwnerRepo, segments: readonly string[]) => void;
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

  const consider = async (folder: TreeFolder, segments: readonly string[], viaHint = false): Promise<boolean> => {
    const facts = await readCheckoutFacts(folder, budget, wants);
    if (facts && !viaHint) {
      options.onOrigin?.(facts.origin, segments);
    }
    const match = facts ? matchOf(facts.origin) : undefined;
    if (!facts || !match || found.length >= CHECKOUT_CANDIDATES_MAX) {
      return false;
    }
    found.push({ folder, viaHint, path: pathOf(segments), segments, facts, wanted: match });
    return true;
  };

  if (options.hint) {
    const folder = await openAlong(root, options.hint);
    let kept = false;
    try {
      kept = folder !== null && (await consider(folder, options.hint, true));
    } finally {
      if (folder && folder !== root && !kept) {
        await folder.close();
      }
    }
    if (kept) {
      return found[0] ?? null;
    }
  }

  const search = async (folder: TreeFolder, segments: readonly string[]): Promise<void> => {
    budget.folders -= 1;
    const matched = await consider(folder, segments);
    if ((matched && !options.onOrigin) || segments.length >= CHECKOUT_SEARCH_DEPTH) {
      return;
    }
    const { names, capped } = await namesIn(folder, (name) => !name.startsWith(".") && !SKIPPED_FOLDERS.has(name));
    if (capped) {
      budget.exhausted = true;
    }
    for (const name of names) {
      if (budget.folders <= 0 || budget.bytes <= 0) {
        budget.exhausted = true;
        return;
      }
      const sub = await openSubfolderOrSkip(folder, name);
      if (!sub) {
        continue;
      }
      try {
        await search(sub, [...segments, name]);
      } finally {
        // A folder kept as a candidate stays held for the caller; every other folder on the way is closed.
        if (!found.some((candidate) => candidate.folder === sub)) {
          await sub.close();
        }
      }
    }
  };
  let best: FoundCheckout<R> | null = null;
  try {
    await search(root, []);
    best = chooseCheckout(found);
  } finally {
    // Every candidate but the one answered is closed, also when the search threw: each is a descriptor.
    for (const candidate of found) {
      if (candidate !== best && candidate.folder !== root) {
        await candidate.folder.close().catch(() => undefined);
      }
    }
  }
  return best;
}

export type RecordFile = {
  kind: RecordKind;
  division: string;
  name: string;
  file: string;
  text: string;
  stats?: Stats;
};

/**
 * Hands each record file of the checkout `repo` to `onFile` as it is read
 * (`<division>/tasks/T-*.md`, `<division>/decisions/D-*.md`, and the arc's own `decisions/D-*.md` at the top, whose
 * division is ""), so only what
 * the caller keeps of a file stays in memory. Answers `truncated` when the
 * list may be missing a record: it stopped at `RECORD_FILES_MAX` files or
 * `RECORD_BYTES_MAX` bytes, listed more than `LIST_NAMES_MAX` names in a
 * folder, left out a file that was over the cap, had a second name, was not a
 * plain file, could not be opened or was swapped under the read, or skipped a
 * folder that was a link, could not be opened or was swapped. A division
 * folder whose name is not plain (`DIVISION_NAME`) is not a division.
 *
 * `unsettled` is set when the checkout was changing under the read: a listed
 * file was gone by the time it was looked at, or was swapped. Such a list is
 * not one HEAD vouches for (`workspace.ts` keeps it only briefly).
 */
export async function readRecordFiles(
  repo: TreeFolder,
  onFile: (file: RecordFile) => void,
  reuse?: (file: string, seen: Stats) => boolean,
): Promise<{ files: number; truncated: boolean; unsettled: boolean }> {
  let files = 0;
  let bytes = 0;
  let truncated = false;
  let unsettled = false;
  let full = false;
  const left = () => {
    truncated = true;
  };
  // One record folder: its record files, read as `<path>/<name>` of `division`. Answers false once a limit is reached.
  const readRecordFolder = async (records: TreeFolder, kind: RecordKind, division: string, path: string) => {
    const listed = await namesIn(records, (name) => recordIdOfFile(kind, name) !== null);
    if (listed.capped) {
      truncated = true;
    }
    for (const name of listed.names) {
      if (files >= RECORD_FILES_MAX || bytes >= RECORD_BYTES_MAX) {
        truncated = true;
        full = true;
        return;
      }
      const filePath = `${path}/${name}`;
      const read = await readPlain(records, name, RECORD_FILE_MAX_BYTES, reuse ? (s) => reuse(filePath, s) : undefined);
      if (read.kind === "left-out") {
        truncated = true;
        unsettled ||= read.why === "changed";
      } else if (read.kind === "none") {
        unsettled ||= read.gone;
      } else if (read.kind === "reused") {
        files += 1;
        bytes += read.size;
      } else {
        files += 1;
        bytes += read.bytes.length;
        onFile({ kind, division, name, file: filePath, text: read.bytes.toString("utf8"), stats: read.stats });
      }
    }
  };
  // The arc's own decisions, at the repo's top (`decisions/`), with no division (25 Nov 2026). Read first, so the
  // file and byte caps leave out a division's records before the arc's own (5d06abdb's look at #312).
  await withSubfolder(
    repo,
    "decisions",
    async (records) => readRecordFolder(records, "decision", "", "decisions"),
    left,
  );
  // A top folder named for a kind of record holds the arc's own records, not a division's.
  const divisions = await namesIn(
    repo,
    (name) => DIVISION_NAME.test(name) && !(name in Object.prototype) && !ROOT_RECORD_FOLDERS.has(name),
  );
  // `||=`: the top decisions/ is read first now, and what it left out must stay said (5d06abdb's look at #312).
  truncated ||= divisions.capped;
  for (const division of divisions.names) {
    await withSubfolder(
      repo,
      division,
      async (folder) => {
        for (const { folder: kindFolder, kind } of RECORD_FOLDERS) {
          await withSubfolder(
            folder,
            kindFolder,
            async (records) => readRecordFolder(records, kind, division, `${division}/${kindFolder}`),
            left,
          );
          if (full) {
            return;
          }
        }
      },
      left,
    );
    if (full) {
      break;
    }
  }
  return { files, truncated, unsettled };
}

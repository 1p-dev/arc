// How many entries one backup may hold, and, when it would hold more, where
// its files are. The export refuses before it writes a part (`startBackup`,
// from the estimate's walk), the part writer stops at the same bound for what
// the walk could not see, and a restore indexes no more (`import-archive.ts`).
// Light on purpose: the export's start and its writer read it.

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { MAX_ARCHIVE_ENTRIES } from "./manifest.js";

const limit = () =>
  resolveGlobalSingleton<{ maxEntries: number }>(Symbol.for("player-one.backup.import-archive.limits"), () => ({
    maxEntries: MAX_ARCHIVE_ENTRIES,
  }));

/** The most entries a backup may hold: `MAX_ARCHIVE_ENTRIES`, unless a test lowered it. */
export function archiveEntryLimit(): number {
  return limit().maxEntries;
}

/** Tests: lower the entry bound (null restores it). */
export function setArchiveEntryLimitForTests(maxEntries: number | null): void {
  limit().maxEntries = maxEntries ?? MAX_ARCHIVE_ENTRIES;
}

/** How deep folders are counted: deep enough for `workspaces/<id>/<project>/node_modules/<package>`. */
const COUNTED_DEPTH = 6;

/** How many folders a refusal names. */
export const BUSIEST_FOLDERS_NAMED = 5;

/** Files counted per folder, for naming the folders that hold most of a backup's files. */
export class FolderFileCounts {
  total = 0;
  private readonly counts = new Map<string, number>();

  /** Count one file by its `/`-separated path. */
  add(relPath: string): void {
    this.total++;
    const segments = relPath.split("/");
    let folder = "";
    for (let depth = 0; depth < Math.min(segments.length - 1, COUNTED_DEPTH); depth++) {
      folder = depth === 0 ? segments[0] : `${folder}/${segments[depth]}`;
      this.counts.set(folder, (this.counts.get(folder) ?? 0) + 1);
    }
  }

  /**
   * The folders holding the most files, most first. A folder one of whose
   * subfolders holds at least half its files is not named: that subfolder
   * says more (`workspaces/app/node_modules` rather than `workspaces`). Nor is
   * a folder inside one already named (a package inside that `node_modules`).
   */
  busiest(count = BUSIEST_FOLDERS_NAMED): Array<{ folder: string; files: number }> {
    const largestChild = new Map<string, number>();
    for (const [folder, files] of this.counts) {
      const cut = folder.lastIndexOf("/");
      if (cut > 0) {
        const parent = folder.slice(0, cut);
        largestChild.set(parent, Math.max(largestChild.get(parent) ?? 0, files));
      }
    }
    const named: Array<{ folder: string; files: number }> = [];
    const candidates = [...this.counts]
      .filter(([folder, files]) => (largestChild.get(folder) ?? 0) * 2 < files)
      .toSorted(([a, filesA], [b, filesB]) => filesB - filesA || a.localeCompare(b));
    for (const [folder, files] of candidates) {
      if (named.length >= count) {
        break;
      }
      // path-comparison-allow: "/"-separated archive entry names counted by this class, not filesystem paths; nothing is resolved against a tree
      if (!named.some((entry) => folder.startsWith(`${entry.folder}/`))) {
        named.push({ folder, files });
      }
    }
    return named;
  }
}

const number = new Intl.NumberFormat("en-GB");

/** What a backup that would pass the bound says: how many (null when not known yet), the bound, and the busiest folders by name. */
export function tooManyFilesMessage(files: number | null, maxEntries: number, counts: FolderFileCounts): string {
  const busiest = counts.busiest();
  const where =
    busiest.length > 0
      ? ` The folders with the most files: ${busiest
          .map((entry) => `${entry.folder}: ${number.format(entry.files)} files`)
          .join("; ")}.`
      : "";
  const how = files === null ? "more files than" : `about ${number.format(files)} files, more than`;
  return `This backup would hold ${how} the ${number.format(maxEntries)} a restore reads.${where} Clean them up or leave them out, then try again.`;
}

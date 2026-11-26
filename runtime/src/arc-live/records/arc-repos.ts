/**
 * The records repos an arc names for Live arc (A-1125-60, Frank 26 Nov 2026 01:33: "6 ok, but can we group them please
 * (tabs)"). The arc's map, `arc/ARC.md` at the top of one of the project's own workspaces, holds a marked list:
 *
 *     <!-- records-repos -->
 *     - Arc: `example-org/private-repo`
 *     - Company: `example-org/private-repo` `arc-000000000000`
 *
 * One line per repo: a name to show, the repo in backticks, and optionally the folders (divisions) read from it, each
 * in backticks; the repo's own top `decisions/` is read with them. The list ends at the first line that is not a `- ` line. Anything else in the file is not read.
 *
 * The file is one an agent can write, so it is read as the records are (`walk.ts`): through held folders, a regular
 * file of one name only, capped; and parsed by plain string handling, each part checked against a fixed shape. It
 * names repos only: their checkouts are still found in the project's own workspaces by their origin, and git never runs.
 */

import { withoutControlOrInvisibleCharacters } from "../../shared/text/control-characters.js";
import { type PinnedDirectory, pinContainedDirectorySync } from "../../workspaces/pinned-fs.js";
import { holdPinnedFolder } from "../../workspaces/pinned-tree.js";
import { readPlain, withSubfolder } from "./folders.js";
import { DIVISION_NAME } from "./walk.js";

/** The most of `ARC.md` read; the map is a few kilobytes. */
export const ARC_FILE_MAX_BYTES = 64 * 1024;
/** The most repos a list names; more are not read. */
export const ARC_RECORD_REPOS_MAX = 20;
/** The most folders a line limits its repo to. */
const FOLDERS_MAX = 50;
const NAME_MAX = 60;
const MARK = "<!-- records-repos -->";

/** A GitHub owner and repository name, one segment each; nothing that could step out of either. */
const OWNER_REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

export type ArcRecordRepo = {
  /** The name a page shows for it ("Company"), else the repo's own name. */
  name: string;
  owner: string;
  repo: string;
  /** The division folders read from it, and its top `decisions/` with them; null for every division folder. */
  divisions: string[] | null;
};

/** The parts of a line between backticks, in order; an unclosed one is not a part. */
function ticked(line: string): string[] {
  const parts: string[] = [];
  let at = line.indexOf("`");
  while (at >= 0) {
    const end = line.indexOf("`", at + 1);
    if (end < 0) {
      break;
    }
    parts.push(line.slice(at + 1, end));
    at = line.indexOf("`", end + 1);
  }
  return parts;
}

/** A shown name: the words before the repo, without a closing colon, printable and short. */
function shownName(words: string, fallback: string): string {
  let name = words.trim();
  if (name.endsWith(":")) {
    name = name.slice(0, -1).trim();
  }
  // No control, bidi or invisible character, as every text field of a record (`parse.ts`).
  const clean = withoutControlOrInvisibleCharacters(name.slice(0, NAME_MAX * 4))
    .slice(0, NAME_MAX)
    .trim();
  return clean || fallback;
}

/** Pure. The repos the marked list names, in order, each once; null when the text holds no list. */
export function parseArcRecordRepos(text: string): ArcRecordRepo[] | null {
  const lines = text.slice(0, ARC_FILE_MAX_BYTES).split("\n");
  const mark = lines.findIndex((line) => line.trim() === MARK);
  if (mark < 0) {
    return null;
  }
  const repos: ArcRecordRepo[] = [];
  const seen = new Set<string>();
  for (const raw of lines.slice(mark + 1)) {
    const line = raw.trim();
    if (!line.startsWith("- ")) {
      break;
    }
    if (repos.length >= ARC_RECORD_REPOS_MAX) {
      break;
    }
    const parts = ticked(line);
    const named = parts[0];
    if (!named || !OWNER_REPO.test(named)) {
      continue;
    }
    const key = named.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const [owner, repo] = named.split("/") as [string, string];
    // A name of dots only is no repo GitHub allows, and `..` would step out of its owner.
    if (/^\.+$/.test(repo)) {
      continue;
    }
    const folders = parts
      .slice(1, 1 + FOLDERS_MAX)
      .filter((folder) => DIVISION_NAME.test(folder) && !(folder in Object.prototype));
    repos.push({
      name: shownName(line.slice(2, line.indexOf("`")), repo),
      owner,
      repo,
      divisions: folders.length > 0 ? folders : null,
    });
  }
  return repos;
}

async function readListIn(workspaceReal: string): Promise<ArcRecordRepo[] | null> {
  let pin: PinnedDirectory;
  try {
    pin = pinContainedDirectorySync(workspaceReal, workspaceReal);
  } catch {
    return null;
  }
  try {
    // The held root is the pin's own, closed with it, as `workspace.ts` holds it.
    const root = await holdPinnedFolder(pin);
    const read = await withSubfolder(root, "arc", (arc) => readPlain(arc, "ARC.md", ARC_FILE_MAX_BYTES));
    return read?.kind === "text" ? parseArcRecordRepos(read.bytes.toString("utf8")) : null;
  } finally {
    pin.close();
  }
}

/**
 * The marked list of the first of the project's workspaces whose `arc/ARC.md` holds one, or null when none does (the
 * method then reads as it did, one repo of the project's memory). A workspace that cannot be read is passed over.
 */
export async function readArcRecordRepos(workspaces: readonly string[]): Promise<ArcRecordRepo[] | null> {
  for (const workspace of workspaces) {
    const listed = await readListIn(workspace).catch(() => null);
    if (listed) {
      return listed;
    }
  }
  return null;
}

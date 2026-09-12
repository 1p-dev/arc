/**
 * Ask Fold to have another go at the files it could not index.
 *
 * There is no "retry these files" route on Fold. What exists is
 * `POST /projects/:id/notify-changes`, the file-watcher's own entry point,
 * which takes `changed: [...]` and queues an IndexRepo job over exactly that
 * list (crates/fold-core/src/api/projects.rs). That is the targeted job the
 * brief asked for, and it is public. Two limits come with it and both are
 * handled here rather than surfacing as a raw 400:
 *
 * - It is for LOCAL projects only. A github/gitlab project answers 400, and the
 *   honest fallback is a force-less reindex of the whole project, which is
 *   incremental and therefore cheap -- Fold skips every file whose content hash
 *   is unchanged.
 * - Every path must be normal and RELATIVE to the project root. Fold's own
 *   report may hand back either spelling, so paths are made relative here and
 *   anything that cannot be made safe is rejected by name rather than sent.
 *
 * `force` is never passed. A full re-summarise of a whole corpus is a token
 * event with its own confirmation gate (`reindexFoldProject`), and "some files
 * did not index" is not a reason to pay for one.
 */

import path from "node:path";
import { relativeWithin } from "../../canon/paths.js";
import type { FoldClient, FoldProject } from "../fold-client.js";

/** Beyond this, retry the project instead of naming files: the job payload stops being a list and becomes a scan. */
export const FOLD_RETRY_UNINDEXED_MAX_PATHS = 500;

export type FoldRetryUnindexedResult = {
  /** `files` queued a job over the named files; `project` queued an incremental reindex. */
  mode: "files" | "project";
  job_id: string | null;
  message: string;
  /** The paths actually sent, project-root-relative. */
  paths: string[];
  /** Paths that could not be made safe, kept so the caller can say which and why. */
  rejected: string[];
};

/**
 * A path Fold will accept on notify-changes: relative to the project root, no
 * `.` or `..` segment, not empty. Null for anything else.
 *
 * The containment test goes through the canon's `relativeWithin`, which is the
 * one API in this repository allowed to answer "is this path inside that root"
 * -- a hand-rolled prefix test here would be helper fifty-one, the class that
 * stopped a runtime booting on 2026-09-02 by reading `~/.openclaw/...` and
 * `~/.easy/...` as different directories. Answering containment and the
 * remainder in ONE call is also the rule that keeps the two from disagreeing.
 *
 * `realpath: false` because these paths are in FOLD's path space, not this
 * runtime's: one workspace is `/data/workspaces/bay` to Fold and
 * `/home/node/.openclaw/workspaces/bay` here. Statting Fold's spelling on our
 * filesystem would ask a question about the wrong machine's disk and answer it
 * wrongly, so the comparison stays lexical, which is all that is needed for a
 * path that came from Fold and is going straight back to it.
 *
 * A relative input is joined onto the root and validated the same way, so one
 * rule covers both spellings and `../` cannot escape by either route.
 */
export function toFoldRelativePath(input: string, rootPath: string | null | undefined): string | null {
  const value = input?.trim();
  const root = rootPath?.trim();
  // No root is not a reason to trust a path: there is nothing to validate it
  // against, and sending an unvalidated path is how a retry queues work on
  // somebody else's tree.
  if (!value || !root) {
    return null;
  }
  const absolute = path.isAbsolute(value) ? value : path.join(root, value);
  const relative = relativeWithin(root, absolute, { realpath: false });
  // "" means the candidate IS the root, which is a directory and not a file.
  return relative === null || relative === "" ? null : relative;
}

export async function retryFoldUnindexed(
  client: Pick<FoldClient, "notifyChanges" | "reindexProject">,
  project: Pick<FoldProject, "id" | "root_path" | "provider">,
  options: { paths?: readonly string[] } = {},
): Promise<FoldRetryUnindexedResult> {
  const requested = options.paths ?? [];
  const paths: string[] = [];
  const rejected: string[] = [];
  for (const raw of requested) {
    const relative = toFoldRelativePath(raw, project.root_path);
    if (relative) {
      paths.push(relative);
    } else {
      rejected.push(raw);
    }
  }
  const unique = [...new Set(paths)];

  const reindexProject = async (why: string): Promise<FoldRetryUnindexedResult> => {
    const reindex = await client.reindexProject(project.id);
    return {
      mode: "project",
      job_id: reindex.job_id ?? null,
      message: `${why} Fold is reindexing the project incrementally; unchanged files are skipped.`,
      paths: [],
      rejected,
    };
  };

  if (unique.length === 0) {
    return reindexProject(rejected.length > 0 ? "None of those paths could be used." : "No files were named.");
  }
  if (unique.length > FOLD_RETRY_UNINDEXED_MAX_PATHS) {
    return reindexProject(`More than ${FOLD_RETRY_UNINDEXED_MAX_PATHS} files were named.`);
  }
  if (project.provider !== "local") {
    return reindexProject("Fold only takes a file list for a local project.");
  }

  try {
    const response = await client.notifyChanges(project.id, { changed: unique, removed: [] });
    return {
      mode: "files",
      job_id: response.job_id ?? null,
      message: response.message || `Fold is reindexing ${unique.length} file(s).`,
      paths: unique,
      rejected,
    };
  } catch (error) {
    // 400 is Fold refusing the shape -- not a local project, or a path it will
    // not take. Anything else (auth, outage) is a real failure and is the
    // caller's to report, not something to paper over with a whole-project job.
    const status = (error as { status?: unknown } | null)?.status;
    if (status === 400) {
      return reindexProject("Fold would not take that file list.");
    }
    throw error;
  }
}

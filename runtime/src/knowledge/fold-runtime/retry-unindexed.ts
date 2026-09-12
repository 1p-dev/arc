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
 * `.` or `..` segment, not empty.
 *
 * Returns null for anything else. The absolute form is accepted and stripped
 * only when it actually sits under this project's root -- an absolute path
 * pointing somewhere else is a different project's file or a mistake, and
 * quietly re-rooting it would queue work against the wrong tree.
 */
export function toFoldRelativePath(input: string, rootPath: string | null | undefined): string | null {
  const value = input?.trim();
  if (!value) {
    return null;
  }
  let candidate = value;
  const root = rootPath?.trim().replace(/\/+$/u, "");
  if (candidate.startsWith("/")) {
    if (!root || !candidate.startsWith(`${root}/`)) {
      return null;
    }
    candidate = candidate.slice(root.length + 1);
  }
  candidate = candidate.replace(/^\.\//u, "");
  if (!candidate || candidate.startsWith("/")) {
    return null;
  }
  const segments = candidate.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return candidate;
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

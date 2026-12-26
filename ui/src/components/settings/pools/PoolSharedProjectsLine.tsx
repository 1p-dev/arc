import { Fragment } from "react";
import { FolderKanban } from "lucide-react";
import { poolSharingLineShows, type PoolUsedByProjectRef } from "./poolProjects";

/** Up to this many projects are all named; past it, the first two are and the rest are counted. */
const MAX_ALL_NAMED = 3;
const NAMED_WHEN_COUNTING = 2;

function everyProject(count: number): string {
  if (count === 2) return "both";
  if (count === 3) return "all three";
  return `all ${count}`;
}

/**
 * Names the projects that share a pool, beside controls that save on a click,
 * so whoever changes one sees who else it reaches first.
 *
 * `projects` is `projectsUsingPool`'s answer, the list "Used by" shows. A pool
 * one project uses says nothing. After a failed read the list may be empty or
 * out of date, so the line says that instead of giving names or a number.
 */
export function PoolSharedProjectsLine({
  projects,
  readFailed = false,
}: {
  projects: readonly PoolUsedByProjectRef[];
  readFailed?: boolean;
}) {
  if (!poolSharingLineShows(projects.length, readFailed)) return null;

  const named =
    projects.length <= MAX_ALL_NAMED ? projects : projects.slice(0, NAMED_WHEN_COUNTING);
  const othersCount = projects.length - named.length;
  const lastJoin = named.length + (othersCount > 0 ? 1 : 0) - 2;

  return (
    <p
      className="flex items-start gap-1.5 text-xs text-foreground"
      data-pool-shared-projects={readFailed ? "unread" : projects.length}
    >
      <FolderKanban
        className="mt-px h-3.5 w-3.5 shrink-0 text-muted-foreground"
        aria-hidden="true"
      />
      {readFailed ? (
        <span>
          Couldn&apos;t read which projects use this pool. A change here may apply to more than one.
        </span>
      ) : (
        <span className="min-w-0 break-words">
          {named.map((project, index) => (
            <Fragment key={project.id}>
              <b className="font-semibold">{project.name}</b>
              {index < lastJoin ? ", " : index === lastJoin ? " and " : null}
            </Fragment>
          ))}
          {othersCount > 0 ? `${othersCount} other projects` : null}
          {` share this pool. A change here applies to ${everyProject(projects.length)}.`}
        </span>
      )}
    </p>
  );
}

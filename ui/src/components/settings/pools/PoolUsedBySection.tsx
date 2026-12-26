import { useState, type MouseEvent, type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { ArrowRight, FolderKanban, KeyRound, Terminal } from "lucide-react";
import { projectEffectivePoolId, projectHasPoolSettings } from "@/components/pools/pool-chooser-model";
import { Skeleton } from "@/components/ui/skeleton";
import type { AccountPool } from "@/gateway/accountPools";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { PROJECT_ADVANCED_ROUTE } from "@/lib/project-routes";
import { harnessPath } from "@/pages/admin/harnesses/model";
import type { ApiKeyRecord } from "@/pages/api-keys/key-format";
import { HarnessesWithoutPool, type HarnessWithoutPool } from "./HarnessesWithoutPool";
import { poolSharingLineShows, projectsUsingPool, type PoolUsedByProjectRef } from "./poolProjects";

export type PoolUsedByHarnessRef = {
  id: string;
  label: string;
  poolId: string;
  detail?: string;
};

const MAX_VISIBLE_PROJECTS = 4;

function formatNameList(names: readonly string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function RowLink({
  to,
  onClick,
  dataAttr,
  children,
}: {
  to: string;
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
  dataAttr: Record<string, string>;
  children: ReactNode;
}) {
  const inRouter = useInRouterContext();
  const className =
    "flex w-full items-center justify-between gap-3 rounded-lg px-2 py-2.5 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11";
  if (inRouter) {
    return (
      <Link to={to} onClick={onClick} className={className} {...dataAttr}>
        {children}
      </Link>
    );
  }
  return (
    <a href={to} onClick={onClick} className={className} {...dataAttr}>
      {children}
    </a>
  );
}

/**
 * Used by: projects, harnesses and API keys on this pool, each a link to where
 * that choice is edited.
 *
 * Flat, heading-led section directly on the page (no card wrapper). Hidden
 * completely in Default Pool only mode so zero pool words leak.
 */
export function PoolUsedBySection({
  pool,
  multiPool,
  projects,
  projectsReadFailed = false,
  harnesses = [],
  harnessesWithoutPool = [],
  harnessesLoading = false,
  harnessesError = false,
  boundKeys,
  onSelectProject,
}: {
  pool: AccountPool;
  multiPool: boolean;
  projects: readonly PoolUsedByProjectRef[];
  projectsReadFailed?: boolean;
  harnesses?: readonly PoolUsedByHarnessRef[];
  /** Harnesses whose saved settings are damaged or can't be read, so no pool lists them. */
  harnessesWithoutPool?: readonly HarnessWithoutPool[];
  harnessesLoading?: boolean;
  harnessesError?: boolean;
  boundKeys: readonly ApiKeyRecord[];
  onSelectProject?: (projectId: string) => void;
}) {
  const [showAllProjects, setShowAllProjects] = useState(false);
  const [seededPoolId, setSeededPoolId] = useState(pool.id);
  if (seededPoolId !== pool.id) {
    setSeededPoolId(pool.id);
    setShowAllProjects(false);
  }
  const showHarnessesLoader = useDelayedTrue(harnessesLoading, LOADER_DELAY_MS);

  const poolProjects = projectsUsingPool(pool, projects);

  const poolHarnesses = harnesses.filter((harness) => harness.poolId === pool.id);

  // Hide Used by completely in Default Pool only so zero pool words leak when
  // an installation has 2+ projects on a single pool (PoolBoundKeysSection
  // already shows any bound API keys).
  if (!multiPool) {
    return null;
  }

  const totalCount = poolProjects.length + poolHarnesses.length + boundKeys.length;

  const visibleProjects = showAllProjects
    ? poolProjects
    : poolProjects.slice(0, MAX_VISIBLE_PROJECTS);
  const hiddenProjectsCount = Math.max(0, poolProjects.length - visibleProjects.length);

  // After a failed read the projects held may be out of date, so they are listed but never counted.
  const affectParts = [
    poolProjects.length > 0 && !projectsReadFailed
      ? `${poolProjects.length} ${poolProjects.length === 1 ? "project" : "projects"}`
      : null,
    poolHarnesses.length > 0
      ? `${poolHarnesses.length} ${poolHarnesses.length === 1 ? "harness" : "harnesses"}`
      : null,
    boundKeys.length > 0
      ? `${boundKeys.length} ${boundKeys.length === 1 ? "API key" : "API keys"}`
      : null,
  ].filter((part): part is string => Boolean(part));

  const harnessesLoadingSkeleton = (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      data-used-by-harnesses-loading
      className="flex items-center justify-between gap-3 px-2 py-2.5"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <Skeleton className="h-4 w-4 shrink-0 rounded-sm" />
        <div className="space-y-1.5">
          <Skeleton className="h-3.5 w-28 rounded-md" />
          <Skeleton className="h-3 w-20 rounded-md" />
        </div>
      </div>
      <Skeleton className="h-3.5 w-16 rounded-md" />
      <span className="sr-only">Checking harnesses…</span>
    </div>
  );

  return (
    <section
      aria-labelledby="pool-used-by-heading"
      className="space-y-2 border-t border-border pt-4"
      data-pool-used-by={pool.id}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 id="pool-used-by-heading" className="text-sm font-semibold text-foreground">
          Used by
        </h3>
        {affectParts.length > 0 ? (
          <span className="text-xs tabular-nums text-muted-foreground">
            {affectParts.join(" · ")}
          </span>
        ) : !harnessesLoading && !harnessesError && !projectsReadFailed && harnessesWithoutPool.length === 0 ? (
          <span className="text-xs tabular-nums text-muted-foreground">Nothing yet</span>
        ) : null}
      </div>

      {totalCount === 0 ? (
        harnessesLoading ? (
          <div aria-busy="true" data-used-by-loading className="min-h-11">
            {showHarnessesLoader ? harnessesLoadingSkeleton : null}
          </div>
        ) : projectsReadFailed ? (
          <p className="text-xs text-muted-foreground" data-used-by-projects-error>
            {harnessesError
              ? `No API keys use ${pool.name}. Projects and harnesses could not be read.`
              : `No ${harnessesWithoutPool.length > 0 ? "API keys or other harnesses" : "harnesses or API keys"} use ${pool.name}. Projects could not be read.`}
          </p>
        ) : harnessesError ? (
          <p className="text-xs text-muted-foreground" data-used-by-harnesses-error>
            No projects or API keys use {pool.name}. Harnesses could not be read.
          </p>
        ) : harnessesWithoutPool.length > 0 ? (
          <p className="text-xs text-muted-foreground">
            No projects, API keys or other harnesses use {pool.name}.
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">
            No projects, harnesses or API keys use {pool.name} yet.
          </p>
        )
      ) : (
        <>
          <div className="divide-y divide-border/60">
            {visibleProjects.map((project) => {
              const projectPoolId = projectEffectivePoolId(project);
              const roleLabel =
                projectPoolId === pool.id
                  ? "Project pool"
                  : !projectHasPoolSettings(project) && pool.isDefault
                    ? "Project (follows Default Pool)"
                    : "Allowed pool";
              return (
                <RowLink
                  key={project.id}
                  to={PROJECT_ADVANCED_ROUTE}
                  onClick={() => onSelectProject?.(project.id)}
                  dataAttr={{ "data-used-by-project": project.id }}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <FolderKanban
                      className="h-4 w-4 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">{project.name}</p>
                      <p className="truncate text-xs text-muted-foreground">{roleLabel}</p>
                    </div>
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
                    Project settings
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                </RowLink>
              );
            })}

            {hiddenProjectsCount > 0 ? (
              <button
                type="button"
                onClick={() => setShowAllProjects(true)}
                data-used-by-more-projects
                className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
              >
                <span>{`${hiddenProjectsCount} more ${hiddenProjectsCount === 1 ? "project" : "projects"}`}</span>
                <span>Show all</span>
              </button>
            ) : null}

            {poolHarnesses.map((usage) => (
              <RowLink
                key={usage.id}
                to={harnessPath(usage.id)}
                dataAttr={{ "data-used-by-harness": usage.id }}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <Terminal
                    className="h-4 w-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-foreground">{usage.label}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {usage.detail ?? "Coding harness"}
                    </p>
                  </div>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
                  Harnesses
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
              </RowLink>
            ))}

            {boundKeys.map((key) => (
              <RowLink key={key.id} to="/admin/api-keys" dataAttr={{ "data-used-by-key": key.id }}>
                <div className="flex min-w-0 items-center gap-2.5">
                  <KeyRound className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-foreground">{key.name}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      API key · <code className="font-mono">{key.keyPrefix}…</code>
                    </p>
                  </div>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
                  API keys
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
              </RowLink>
            ))}

            {harnessesLoading && showHarnessesLoader ? harnessesLoadingSkeleton : null}
          </div>

          {projectsReadFailed ? (
            <p className="text-xs text-muted-foreground" data-used-by-projects-error>
              {poolProjects.length > 0
                ? "Projects could not be read again, so the ones listed may be out of date."
                : "Projects could not be read."}
            </p>
          ) : null}

          {!harnessesLoading && harnessesError ? (
            <p className="text-xs text-muted-foreground" data-used-by-harnesses-error>
              Harnesses could not be read.
            </p>
          ) : null}
        </>
      )}

      {harnessesLoading ? null : <HarnessesWithoutPool harnesses={harnessesWithoutPool} />}

      {/* Said here only while the tab has no line naming the projects that share the pool. */}
      {totalCount > 1 && !poolSharingLineShows(poolProjects.length, projectsReadFailed) ? (
        <p className="text-xs text-muted-foreground" data-pool-shared-projects-note>
          Changes here affect {formatNameList(affectParts)}.
        </p>
      ) : null}
    </section>
  );
}

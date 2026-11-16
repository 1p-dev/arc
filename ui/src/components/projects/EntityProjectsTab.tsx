import { useId, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { ENTITY_PROJECTS_CARD_CLASS, ENTITY_PROJECTS_LIST_CLASS, EntityProjectRow } from "@/components/projects/EntityProjectRow";
import { EntityProjectsHeader } from "@/components/projects/EntityProjectsHeader";
import { EntityProjectsToolbar, type EntityProjectsFilter } from "@/components/projects/EntityProjectsToolbar";
import { entityProjectsCopy } from "@/components/projects/entity-projects-copy";
import { useEntityProjectMembership } from "@/components/projects/use-entity-project-membership";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import { RadioGroup } from "@/components/ui/radio-group";
import { useProject } from "@/contexts/ProjectContext";
import { useOrderedProjects } from "@/hooks/useOrderedProjects";
import { filterProjectTreeRows, projectBreadcrumb } from "@/lib/project-tree";
import { cn } from "@/lib/utils";
import { DEFAULT_PROJECT_ID, type ProjectEntityType } from "@/monitors/projects";

/** A list this long gets the search and the assigned filter; a shorter one is read at a glance. */
const TOOLBAR_FROM_ROWS = 8;
const NO_PROJECT_IDS: ReadonlySet<string> = new Set();

/**
 * The Projects tab of a thing's own page: the agent, Memory Space, Workspace,
 * job, flow, scheduled task and contact list pages all draw this one.
 *
 * It is one of its page's tabs and sits in the page's frame as they do
 * (operator, 2026-11-11: "padding issues", "the header is weak and the search
 * and stuff are old layout"): a section header on the page's own paint, the
 * shared search field and the segmented assigned filter under it, and the
 * projects as rows on one surface card. Nothing here is sticky or paints a
 * band: the page's menu is the only thing that stays on screen, and an opaque
 * block under it showed as a panel that stopped short of the page's edge.
 */
export function EntityProjectsTab({
  entityType,
  entityId,
  entityLabel,
  ownerAgentId = null,
}: {
  entityType: ProjectEntityType;
  entityId: string;
  entityLabel: string;
  ownerAgentId?: string | null;
}) {
  const navigate = useNavigate();
  const headingId = useId();
  const { projects: unorderedProjects } = useProject();
  // The selector's tree and order: children under their parent, each level
  // pinned and then most recently used (useOrderedProjects).
  const projectRows = useOrderedProjects(unorderedProjects);
  const membership = useEntityProjectMembership({ entityType, entityId, ownerAgentId });
  const { projectIds, eligibility, singleProject, contextManaged, savingProjectId, toggleProject } = membership;
  const [query, setQuery] = useState("");
  // The filter keeps the assignments it was chosen over, so a project unticked
  // under Assigned stays in view, unticked, rather than leaving the list under
  // the pointer; choosing a filter again reads the assignments afresh.
  // Assigned and Not assigned list exactly their projects, out of the tree
  // (each row then says where it sits); All is the tree.
  const [filter, setFilter] = useState<{ value: EntityProjectsFilter; basis: ReadonlySet<string> }>({
    value: "all",
    basis: NO_PROJECT_IDS,
  });

  const assignedIds = useMemo(() => new Set(projectIds ?? []), [projectIds]);
  const assignedCount = useMemo(
    () => projectRows.reduce((count, row) => count + (assignedIds.has(row.project.id) ? 1 : 0), 0),
    [assignedIds, projectRows],
  );
  const flat = filter.value !== "all";
  // In the tree a search match keeps its parents above it, so the list still says where it sits.
  const visibleProjects = useMemo(() => {
    if (filter.value === "all") return filterProjectTreeRows(projectRows, query);
    const kept = projectRows
      .filter((row) => filter.basis.has(row.project.id) === (filter.value === "assigned"))
      .map((row) => ({ ...row, depth: 0 }));
    return filterProjectTreeRows(kept, query);
  }, [filter, projectRows, query]);

  if (!membership.enabled) {
    return (
      <p className="py-12 text-center text-sm text-muted-foreground">
        Projects are not available on this runtime.
      </p>
    );
  }

  if (eligibility === "owner-bound") {
    const resourceName = entityType === "memory" ? "Memory Space" : "Workspace";
    const effectiveOwnerAgentId = ownerAgentId ?? membership.owner?.agentId ?? null;
    const ownerName = membership.owner?.reason === "workspace_contains_memory_spaces"
      ? "its Memory Space"
      : effectiveOwnerAgentId
        ? "its agent"
        : "its owner";
    return (
      <section aria-labelledby={headingId} className="space-y-5">
        <EntityProjectsHeader
          headingId={headingId}
          title={`Projects for this ${resourceName}`}
          description={`Project membership for this ${resourceName} is managed through its owner.`}
        />
        <div className={cn(ENTITY_PROJECTS_CARD_CLASS, "px-4 py-10 text-center")}>
          <p className="text-sm font-medium text-foreground">Follows {ownerName}</p>
          <p className="mx-auto mt-1 max-w-xl text-xs text-muted-foreground">
            This {resourceName} moves between projects with {ownerName} and cannot
            be assigned separately here.
          </p>
          {effectiveOwnerAgentId ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-4"
              onClick={() => {
                navigate(`/agents/${encodeURIComponent(effectiveOwnerAgentId)}/projects`);
              }}
            >
              Open agent Projects
            </Button>
          ) : null}
        </div>
      </section>
    );
  }

  const copy = entityProjectsCopy(entityType, entityLabel, { contextManaged, singleProject });

  if (eligibility === "unavailable") {
    return (
      <section aria-labelledby={headingId} className="space-y-5">
        <EntityProjectsHeader
          headingId={headingId}
          title={copy.title}
          description="This agent is not available in Project Connections."
        />
        <div className={cn(ENTITY_PROJECTS_CARD_CLASS, "px-4 py-10 text-center text-sm text-muted-foreground")}>
          Refresh the agent list, then try again.
        </div>
      </section>
    );
  }

  const loading = (projectIds === null || eligibility === "checking") && membership.error === null;
  const listed = projectIds !== null && eligibility === "mutable" && membership.error === null;
  const lockedReason = entityType === "agent"
    ? "This agent's project membership is managed by the system."
    : "This assignment is inherited and cannot be changed here.";
  const rows = listed
    ? visibleProjects.map(({ project, depth }) => {
        const checked = assignedIds.has(project.id);
        return (
          <EntityProjectRow
            key={project.id}
            project={project}
            depth={depth}
            path={flat ? projectBreadcrumb(unorderedProjects, project.id) || undefined : undefined}
            control={singleProject ? "radio" : "checkbox"}
            checked={checked}
            disabled={savingProjectId !== null && savingProjectId !== project.id}
            locked={!membership.membershipMutable || membership.lockedProjectIds.has(project.id)}
            soleDefault={
              !contextManaged &&
              !singleProject &&
              checked &&
              project.id === DEFAULT_PROJECT_ID &&
              projectIds.length === 1
            }
            pending={savingProjectId === project.id}
            lockedReason={lockedReason}
            onCheckedChange={(value) => void toggleProject(project.id, value)}
          />
        );
      })
    : null;
  const nothingToShow = listed && visibleProjects.length === 0 ? (
    <p className="px-4 py-10 text-center text-sm text-muted-foreground">
      {query.trim()
        ? `No projects match "${query.trim()}".`
        : filter.value === "assigned"
          ? "No project is assigned yet."
          : filter.value === "unassigned"
            ? "Every project is assigned."
            : "No projects found."}
    </p>
  ) : null;

  return (
    <section aria-labelledby={headingId} className="space-y-5">
      <EntityProjectsHeader
        headingId={headingId}
        title={copy.title}
        description={copy.description}
        // A read that failed has no count to give: "Loading assignments" beside the error would say it is still going.
        count={
          singleProject || membership.error !== null
            ? undefined
            : { assigned: listed ? assignedCount : null, total: projectRows.length }
        }
      />

      {loading ? (
        <div className={cn(ENTITY_PROJECTS_CARD_CLASS, "flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground")}>
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading projects...
        </div>
      ) : null}

      {membership.error ? (
        <Notice tone="danger" accent>
          <NoticeText>{membership.error}</NoticeText>
          <div>
            <Button className="mt-3" size="sm" variant="outline" onClick={() => void membership.refresh()}>
              Try again
            </Button>
          </div>
        </Notice>
      ) : null}

      {listed ? (
        <div className="space-y-4">
          {projectRows.length >= TOOLBAR_FROM_ROWS ? (
            <EntityProjectsToolbar
              query={query}
              onQueryChange={setQuery}
              filter={singleProject ? undefined : filter.value}
              onFilterChange={(value) => setFilter({ value, basis: assignedIds })}
              counts={{ assigned: assignedCount, unassigned: projectRows.length - assignedCount }}
              resultCount={visibleProjects.length}
            />
          ) : null}
          {singleProject ? (
            <RadioGroup
              value={projectIds[0]}
              onValueChange={(projectId) => void toggleProject(projectId, true)}
              aria-labelledby={headingId}
              data-testid="entity-projects-list"
              className={cn(ENTITY_PROJECTS_LIST_CLASS, "gap-0")}
            >
              {rows}
              {nothingToShow}
            </RadioGroup>
          ) : (
            <div data-testid="entity-projects-list" className={ENTITY_PROJECTS_LIST_CLASS}>
              {rows}
              {nothingToShow}
            </div>
          )}
        </div>
      ) : null}

      <AlertDialog
        open={membership.sandboxConfirmationProjectId !== null}
        onOpenChange={(open) => {
          if (!open) membership.setSandboxConfirmationProjectId(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Add this sandboxed agent?</AlertDialogTitle>
            <AlertDialogDescription>
              This gives the agent access to knowledge and resources connected to
              the project. Confirm only if that access is intended.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const projectId = membership.sandboxConfirmationProjectId;
                membership.setSandboxConfirmationProjectId(null);
                if (projectId) void toggleProject(projectId, true, true);
              }}
            >
              Add agent
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

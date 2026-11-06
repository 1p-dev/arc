import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderKanban, Loader2, Search, X } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";

import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { useOrderedProjects } from "@/hooks/useOrderedProjects";
import { filterProjectTreeRows } from "@/lib/project-tree";
import { projectTreeIndentClass } from "@/components/projects/project-tree-indent";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useProject } from "@/contexts/ProjectContext";
import {
  bulkUpdateContextConnections,
  ContextConnectionsRequestError,
  inspectContextConnectionEntityProjects,
  type ContextConnectionEntityKind,
  type ContextConnectionsEntityProjectsResponse,
} from "@/gateway/contextConnectionsApi";
import { useGateway } from "@/gateway/hooks";
import { projectsMonitor } from "@/monitors/instances";
import { PROJECT_KNOWLEDGE_SCOPE_NOTE_CLASS } from "@/pages/projects/ProjectKnowledgeStickyHeader";
import { RUN_TABLE_ROW_HOVER } from "@/components/dashboard/run-table-grid";
import { cn } from "@/lib/utils";
import {
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  getEntityProjectIds,
  linkEntity,
  unlinkEntity,
  type ProjectEntityType,
} from "@/monitors/projects";
import { Notice, NoticeText } from "@/components/ui/notice";

type Eligibility = "checking" | "mutable" | "owner-bound" | "unavailable";

/**
 * The tab's frame (operator, 2026-10-27: "bad margins, looks wrong in
 * general"): the note and the search row stay on screen on the page's own
 * opaque paint, with no translucent band, and the projects sit on the
 * Dashboard's card with the rows on its 16px inset (private-repo/1p/plans/ui-shell/ B72).
 */
const TOOLBAR = "sticky top-0 z-[9] space-y-3 bg-background pb-3";
const LIST_CARD = "overflow-hidden rounded-2xl bg-card shadow-surface";
const ROW =
  "flex min-h-14 items-center gap-3 border-t border-border px-4 py-2.5 transition-colors first:border-t-0 [content-visibility:auto] [contain-intrinsic-size:0_56px]";

type EntityAuthority = {
  key: string;
  value: Eligibility;
  membershipMutable: boolean;
  sandboxed: boolean;
  lockedProjectIds: string[];
  owner: ContextConnectionsEntityProjectsResponse["owner"];
};

function contextConnectionKind(
  entityType: ProjectEntityType,
): ContextConnectionEntityKind | null {
  if (entityType === "agent") return "agents";
  if (entityType === "memory") return "memory_spaces";
  if (entityType === "workspace") return "workspaces";
  return null;
}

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
  const gateway = useGateway();
  const { enabled, projects: unorderedProjects } = useProject();
  // The selector's tree and order: children under their parent, each level
  // pinned and then most recently used (useOrderedProjects).
  const projectRows = useOrderedProjects(unorderedProjects);
  const [projectIds, setProjectIds] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savingProjectId, setSavingProjectId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [authority, setAuthority] = useState<EntityAuthority | null>(null);
  const [sandboxConfirmationProjectId, setSandboxConfirmationProjectId] =
    useState<string | null>(null);
  const fetchIdRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const singleProject = entityType === "job" || entityType === "scheduled_task";
  const contextKind = contextConnectionKind(entityType);
  const contextManaged = contextKind !== null;
  const followsOwner =
    ownerAgentId !== null &&
    (entityType === "memory" || entityType === "workspace");
  const eligibilityKey = `${entityType}:${entityId}:${ownerAgentId ?? ""}`;
  const dataScopeKey = `${enabled ? "enabled" : "disabled"}:${eligibilityKey}`;
  const [projectIdsScopeKey, setProjectIdsScopeKey] = useState(dataScopeKey);
  if (projectIdsScopeKey !== dataScopeKey) {
    setProjectIdsScopeKey(dataScopeKey);
    setProjectIds(null);
    setError(null);
  }
  const currentAuthority = authority?.key === eligibilityKey ? authority : null;
  const eligibilityValue: Eligibility = followsOwner
    ? "owner-bound"
    : contextKind === null
      ? "mutable"
      : currentAuthority
        ? currentAuthority.value
        : "checking";
  const agentMembershipMutable =
    entityType !== "agent" || currentAuthority?.membershipMutable === true;
  const sandboxedAgent =
    entityType === "agent" && currentAuthority?.sandboxed === true;
  const lockedProjectIdSet = useMemo(
    () => new Set(currentAuthority?.lockedProjectIds ?? []),
    [currentAuthority?.lockedProjectIds],
  );
  // The context's own order: a reorder (a project used, a pin) is not a reason to read the links again.
  const projectIdSignature = unorderedProjects.map((project) => project.id).join("\u0000");

  const refresh = useCallback(async () => {
    if (!enabled || followsOwner) return;
    const fetchId = ++fetchIdRef.current;
    try {
      if (contextKind) {
        const result = await inspectContextConnectionEntityProjects(gateway, {
          kind: contextKind,
          entityId,
        });
        if (fetchId !== fetchIdRef.current) return;
        setAuthority({
          key: eligibilityKey,
          value: result.owner ? "owner-bound" : "mutable",
          membershipMutable: result.membershipMutable,
          sandboxed: result.sandboxed === true,
          lockedProjectIds: result.lockedProjectIds,
          owner: result.owner,
        });
        setProjectIds(result.projectIds);
        setError(null);
        return;
      }
      const membership = await getEntityProjectIds(gateway, entityType, entityId);
      if (fetchId !== fetchIdRef.current) return;
      setProjectIds(membership.length > 0 ? membership : [DEFAULT_PROJECT_ID]);
      setError(null);
    } catch (cause) {
      if (fetchId !== fetchIdRef.current) return;
      setError(cause instanceof Error ? cause.message : "Failed to load projects.");
    }
  }, [
    contextKind,
    eligibilityKey,
    enabled,
    entityId,
    entityType,
    followsOwner,
    gateway,
    projectIdSignature,
  ]);

  useEffect(() => {
    void refresh();
    return () => {
      fetchIdRef.current += 1;
    };
  }, [refresh]);

  useEffect(
    () =>
      gateway.on("projects.updated", () => {
        if (savingProjectId === null) void refresh();
      }),
    [gateway, refresh, savingProjectId],
  );

  // A search match keeps its parents above it, so the list still says where it sits.
  const visibleProjects = useMemo(
    () => filterProjectTreeRows(projectRows, query),
    [projectRows, query],
  );

  const toggleProject = useCallback(
    async (
      projectId: string,
      checked: boolean,
      sandboxConfirmed = false,
    ) => {
      if (
        !projectIds ||
        savingProjectId ||
        !agentMembershipMutable ||
        lockedProjectIdSet.has(projectId)
      ) {
        return;
      }
      if (checked && sandboxedAgent && !sandboxConfirmed) {
        setSandboxConfirmationProjectId(projectId);
        return;
      }
      const previous = projectIds;
      const next = singleProject
        ? [projectId]
        : checked
          ? [...new Set([...previous, projectId])]
          : !contextManaged && previous.length === 1
            ? [DEFAULT_PROJECT_ID]
            : previous.filter((id) => id !== projectId);
      if (
        next.length === previous.length &&
        next.every((id, index) => id === previous[index])
      ) {
        return;
      }

      setProjectIds(next);
      setSavingProjectId(projectId);
      try {
        if (contextManaged) {
          const entitySelection = entityType === "agent"
            ? { agentIds: [entityId] }
            : entityType === "memory"
              ? { memoryIds: [entityId] }
              : { workspaceIds: [entityId] };
          const result = await bulkUpdateContextConnections(gateway, {
            project: projectId,
            ...entitySelection,
            membershipAction: checked ? "ensure" : "remove",
            ...(checked && entityType !== "agent"
              ? { linkPolicy: "use" as const }
              : {}),
            ...(checked && entityType === "agent" && sandboxConfirmed
              ? { confirmSandboxTargets: true }
              : {}),
          });
          const failed = result.results.find(
            (item) => item.status === "failed",
          );
          if (!result.ok || failed) {
            throw new Error(
              failed?.message ?? "Failed to update project access.",
            );
          }
        } else if (checked || singleProject) {
          await linkEntity(gateway, projectId, entityType, entityId);
        } else {
          await unlinkEntity(gateway, projectId, entityType, entityId);
        }
        await Promise.all([refresh(), projectsMonitor.refresh()]);
      } catch (cause) {
        setProjectIds(previous);
        if (
          checked &&
          entityType === "agent" &&
          !sandboxConfirmed &&
          cause instanceof ContextConnectionsRequestError &&
          cause.issues.some(
            (issue) => issue.code === "sandbox_target_confirmation_required",
          )
        ) {
          setSandboxConfirmationProjectId(projectId);
          return;
        }
        toast.error(
          cause instanceof Error
            ? cause.message
            : "Failed to update project membership.",
        );
      } finally {
        setSavingProjectId(null);
      }
    },
    [
      contextManaged,
      entityId,
      entityType,
      gateway,
      agentMembershipMutable,
      lockedProjectIdSet,
      projectIds,
      refresh,
      savingProjectId,
      singleProject,
      sandboxedAgent,
    ],
  );

  const selectionRows = projectIds === null ? null : visibleProjects.map(({ project, depth }) => {
    const checked = projectIds.includes(project.id);
    const isSoleDefault =
      !contextManaged &&
      !singleProject &&
      checked &&
      project.id === DEFAULT_PROJECT_ID &&
      projectIds.length === 1;
    const pending = savingProjectId === project.id;
    const locked =
      !agentMembershipMutable || lockedProjectIdSet.has(project.id);
    return (
      <label
        key={project.id}
        data-project-tree-depth={depth}
        className={cn(
          ROW,
          projectTreeIndentClass(depth, "list"),
          locked ? "cursor-not-allowed opacity-75" : isSoleDefault ? `cursor-default ${RUN_TABLE_ROW_HOVER}` : `cursor-pointer ${RUN_TABLE_ROW_HOVER}`,
        )}
        title={
          locked
            ? entityType === "agent"
              ? "This agent's project membership is managed by the system."
              : "This assignment is inherited and cannot be changed here."
            : isSoleDefault
              ? `Assign another project before removing ${DEFAULT_PROJECT_NAME}.`
              : undefined
        }
      >
        {singleProject ? (
          <RadioGroupItem
            value={project.id}
            disabled={savingProjectId !== null || locked}
            aria-label={project.name}
          />
        ) : (
          <Checkbox
            checked={checked}
            disabled={savingProjectId !== null || isSoleDefault || locked}
            onCheckedChange={(value) => void toggleProject(project.id, value === true)}
            aria-label={project.name}
          />
        )}
        <ProjectAvatar project={project} size="md" />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">{project.name}</span>
            {project.id === DEFAULT_PROJECT_ID ? (
              <Badge variant="secondary">{DEFAULT_PROJECT_NAME}</Badge>
            ) : null}
          </span>
          {project.description ? (
            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
              {project.description}
            </span>
          ) : null}
        </span>
        {locked ? (
          <Badge variant="outline">Locked</Badge>
        ) : pending ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : checked ? (
          <Badge variant="secondary">Assigned</Badge>
        ) : null}
      </label>
    );
  });

  if (!enabled) {
    return (
      <p className="py-12 text-center text-sm text-muted-foreground">
        Projects are not available on this runtime.
      </p>
    );
  }

  if (eligibilityValue === "owner-bound") {
    const resourceName = entityType === "memory" ? "Memory Space" : "Workspace";
    const authorityOwner = currentAuthority?.owner;
    const effectiveOwnerAgentId = ownerAgentId ?? authorityOwner?.agentId ?? null;
    const ownerName = authorityOwner?.reason === "workspace_contains_memory_spaces"
      ? "its Memory Space"
      : effectiveOwnerAgentId
        ? "its agent"
        : "its owner";
    return (
      <div>
        <div data-testid="project-knowledge-toolbar" className={TOOLBAR}>
          <p className={PROJECT_KNOWLEDGE_SCOPE_NOTE_CLASS}>
            Project membership for this {resourceName} is managed through its owner.
          </p>
        </div>
        <div className={cn(LIST_CARD, "px-4 py-10 text-center")}>
          <FolderKanban className="mx-auto h-5 w-5 text-brand-icon" />
          <p className="mt-3 text-sm font-medium">Follows {ownerName}</p>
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
                navigate(
                  `/agents/${encodeURIComponent(effectiveOwnerAgentId)}/projects`,
                );
              }}
            >
              Open agent Projects
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  if (eligibilityValue === "unavailable") {
    return (
      <div>
        <div data-testid="project-knowledge-toolbar" className={TOOLBAR}>
          <p className={PROJECT_KNOWLEDGE_SCOPE_NOTE_CLASS}>
            This agent is not available in Project Connections.
          </p>
        </div>
        <div className={cn(LIST_CARD, "px-4 py-10 text-center text-sm text-muted-foreground")}>
          Refresh the agent list, then try again.
        </div>
      </div>
    );
  }

  return (
    <div>
      <div data-testid="project-knowledge-toolbar" className={TOOLBAR}>
        <p className={PROJECT_KNOWLEDGE_SCOPE_NOTE_CLASS}>
          {entityType === "agent"
            ? "Choose the projects this agent works in. Its primary Memory Space and own Workspace follow automatically."
            : contextManaged
              ? `Choose which projects can use ${entityLabel}. New links start with use-only access; change access from Project Knowledge.`
              : singleProject
                ? `Choose the project that owns ${entityLabel}. Selecting another project moves it.`
                : `Choose where ${entityLabel} appears. Removing its final assignment moves it to ${DEFAULT_PROJECT_NAME}.`}
        </p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {projectRows.length > 7 ? (
              <>
                <div className="relative w-full max-w-md">
                  <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    ref={searchInputRef}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Search projects..."
                    className={query ? "pl-9 pr-11" : "pl-9"}
                  />
                  {query ? (
                    <button
                      type="button"
                      aria-label="Clear project search"
                      className="absolute right-0 top-0 flex h-10 w-11 items-center justify-center"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        setQuery("");
                        searchInputRef.current?.focus();
                      }}
                    >
                      <span className="flex h-6 w-6 items-center justify-center rounded-full bg-muted text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
                        <X className="h-3.5 w-3.5" />
                      </span>
                    </button>
                  ) : null}
                </div>
                <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                  {visibleProjects.length} {visibleProjects.length === 1 ? "result" : "results"}
                </span>
              </>
            ) : (
              <span className="text-xs text-muted-foreground">
                {projectRows.length} {projectRows.length === 1 ? "project" : "projects"}
              </span>
            )}
          </div>
          <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
            {projectIds === null ? "Loading assignments" : `${projectIds.length} assigned`}
          </span>
        </div>
      </div>

      {(projectIds === null || eligibilityValue === "checking") &&
      error === null ? (
        <div className={cn(LIST_CARD, "flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground")}>
          <Loader2 className="h-4 w-4 animate-spin" /> Loading projects...
        </div>
      ) : null}

      {error ? (
        <Notice tone="danger" accent>
          <NoticeText>{error}</NoticeText>
          <div>
            <Button
              className="mt-3"
              size="sm"
              variant="outline"
              onClick={() => void refresh()}
            >
              Try again
            </Button>
          </div>
        </Notice>
      ) : null}

      {projectIds !== null && eligibilityValue === "mutable" && error === null ? (
        singleProject ? (
          <RadioGroup
            value={projectIds[0]}
            onValueChange={(projectId) => void toggleProject(projectId, true)}
            data-testid="entity-projects-list"
            className={cn(LIST_CARD, "gap-0")}
          >
            {selectionRows}
            {visibleProjects.length === 0 ? (
              <p className="border-t border-border px-4 py-10 text-center text-sm text-muted-foreground first:border-t-0">
                No projects found.
              </p>
            ) : null}
          </RadioGroup>
        ) : (
          <div data-testid="entity-projects-list" className={LIST_CARD}>
            {selectionRows}
            {visibleProjects.length === 0 ? (
              <p className="border-t border-border px-4 py-10 text-center text-sm text-muted-foreground first:border-t-0">
                No projects found.
              </p>
            ) : null}
          </div>
        )
      ) : null}

      <AlertDialog
        open={sandboxConfirmationProjectId !== null}
        onOpenChange={(open) => {
          if (!open) setSandboxConfirmationProjectId(null);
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
                const projectId = sandboxConfirmationProjectId;
                setSandboxConfirmationProjectId(null);
                if (projectId) void toggleProject(projectId, true, true);
              }}
            >
              Add agent
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

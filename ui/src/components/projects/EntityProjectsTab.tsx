import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, FolderKanban, Loader2, Search } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import {
  projectKnowledgeRoute,
  type ProjectKnowledgeSection,
} from "@/lib/project-routes";
import { projectsMonitor } from "@/monitors/instances";
import {
  bulkProjectLinks,
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  linkEntity,
  unlinkEntity,
  type ProjectEntityType,
} from "@/monitors/projects";

function knowledgeSectionFor(
  entityType: ProjectEntityType,
): ProjectKnowledgeSection | null {
  if (entityType === "agent") return "agents";
  if (entityType === "memory") return "memory-spaces";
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
  const {
    enabled,
    projects,
    selectedProject,
    selectedProjectId,
  } = useProject();
  const [projectIds, setProjectIds] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savingProjectId, setSavingProjectId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const fetchIdRef = useRef(0);
  const singleProject = entityType === "job" || entityType === "scheduled_task";
  const knowledgeSection = knowledgeSectionFor(entityType);
  const followsOwner =
    ownerAgentId !== null &&
    (entityType === "memory" || entityType === "workspace");

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const fetchId = ++fetchIdRef.current;
    try {
      const membership = await bulkProjectLinks(
        gateway,
        followsOwner ? "agent" : entityType,
      );
      if (fetchId !== fetchIdRef.current) return;
      const membershipId = followsOwner ? ownerAgentId : entityId;
      setProjectIds(
        (membershipId ? membership[membershipId] : undefined) ?? [DEFAULT_PROJECT_ID],
      );
      setError(null);
    } catch (cause) {
      if (fetchId !== fetchIdRef.current) return;
      setError(cause instanceof Error ? cause.message : "Failed to load projects.");
    }
  }, [enabled, entityId, entityType, followsOwner, gateway, ownerAgentId]);

  useEffect(() => {
    setProjectIds(null);
    setError(null);
    void refresh();
    return () => { fetchIdRef.current += 1; };
  }, [refresh]);

  useEffect(() => gateway.on("projects.updated", () => {
    if (savingProjectId === null) void refresh();
  }), [gateway, refresh, savingProjectId]);

  const visibleProjects = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return projects;
    return projects.filter((project) =>
      project.name.toLocaleLowerCase().includes(needle) ||
      project.description?.toLocaleLowerCase().includes(needle),
    );
  }, [projects, query]);

  const assignedProjects = useMemo(
    () =>
      projectIds === null
        ? []
        : projects.filter((project) => projectIds.includes(project.id)),
    [projectIds, projects],
  );

  const toggleProject = useCallback(async (projectId: string, checked: boolean) => {
    if (!projectIds || savingProjectId) return;
    const previous = projectIds;
    const next = singleProject
      ? [projectId]
      : checked
      ? [...new Set([...previous, projectId])]
      : previous.length === 1
        ? [DEFAULT_PROJECT_ID]
        : previous.filter((id) => id !== projectId);
    if (next.length === previous.length && next.every((id, index) => id === previous[index])) return;

    setProjectIds(next);
    setSavingProjectId(projectId);
    try {
      if (checked || singleProject) await linkEntity(gateway, projectId, entityType, entityId);
      else await unlinkEntity(gateway, projectId, entityType, entityId);
      await Promise.all([refresh(), projectsMonitor.refresh()]);
    } catch (cause) {
      setProjectIds(previous);
      toast.error(cause instanceof Error ? cause.message : "Failed to update project membership.");
    } finally {
      setSavingProjectId(null);
    }
  }, [entityId, entityType, gateway, projectIds, refresh, savingProjectId, singleProject]);

  const selectionRows = projectIds === null ? null : visibleProjects.map((project) => {
    const checked = projectIds.includes(project.id);
    const isSoleDefault = !singleProject && checked && project.id === DEFAULT_PROJECT_ID && projectIds.length === 1;
    const pending = savingProjectId === project.id;
    return (
      <label
        key={project.id}
        className={`flex min-h-14 items-center gap-3 px-4 py-3 hover:bg-accent/40 ${isSoleDefault ? "cursor-default" : "cursor-pointer"}`}
        title={isSoleDefault ? `Assign another project before removing ${DEFAULT_PROJECT_NAME}.` : undefined}
      >
        {singleProject ? (
          <RadioGroupItem
            value={project.id}
            disabled={savingProjectId !== null}
            aria-label={project.name}
          />
        ) : (
          <Checkbox
            checked={checked}
            disabled={savingProjectId !== null || isSoleDefault}
            onCheckedChange={(value) => void toggleProject(project.id, value === true)}
            aria-label={project.name}
          />
        )}
        <FolderKanban className="h-4 w-4 shrink-0 text-brand-icon" />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">{project.name}</span>
            {project.id === DEFAULT_PROJECT_ID ? <Badge variant="secondary">{DEFAULT_PROJECT_NAME}</Badge> : null}
          </span>
          {project.description ? <span className="mt-0.5 block truncate text-xs text-muted-foreground">{project.description}</span> : null}
        </span>
        {pending ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /> : checked ? <span className="text-xs text-muted-foreground">Assigned</span> : null}
      </label>
    );
  });

  if (!enabled) {
    return <p className="py-12 text-center text-sm text-muted-foreground">Projects are not available on this gateway.</p>;
  }

  if (knowledgeSection) {
    const selectedProjectName =
      selectedProject?.name ??
      projects.find((project) => project.id === selectedProjectId)?.name ??
      "the selected project";
    const relationshipCopy =
      entityType === "agent"
        ? "An agent brings its primary Memory Space and own Workspace into every project it joins."
        : followsOwner && entityType === "memory"
          ? "This primary Memory Space follows its agent between projects."
          : followsOwner && entityType === "workspace"
            ? "This agent Workspace follows its agent between projects."
        : entityType === "memory"
          ? "Shared Memory Spaces are linked to projects with a clear use policy."
          : "A Workspace and its attached Fold source follow the same project link.";

    return (
      <div className="space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="max-w-2xl">
            <h2 className="text-base font-semibold">Projects</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {relationshipCopy} Project Knowledge is the only place to change
              this relationship.
            </p>
          </div>
          <Button
            type="button"
            className="min-h-11 shrink-0"
            onClick={() => {
              navigate(projectKnowledgeRoute(knowledgeSection));
            }}
          >
            Open {selectedProjectName} Knowledge
            <ArrowUpRight className="h-4 w-4" />
          </Button>
        </div>

        {projectIds === null && error === null ? (
          <div
            className="flex min-h-32 items-center justify-center gap-2 rounded-lg border text-sm text-muted-foreground"
            role="status"
          >
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading project associations…
          </div>
        ) : null}

        {error ? (
          <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
            <p className="text-destructive">{error}</p>
            <Button
              type="button"
              className="mt-3 min-h-11"
              variant="outline"
              onClick={() => void refresh()}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {projectIds !== null && error === null ? (
          assignedProjects.length > 0 ? (
            <div
              className="divide-y overflow-hidden rounded-lg border bg-card"
              aria-label={`Projects associated with ${entityLabel}`}
            >
              {assignedProjects.map((project) => (
                <div
                  key={project.id}
                  className="flex min-h-14 items-center gap-3 px-4 py-3"
                >
                  <FolderKanban className="h-4 w-4 shrink-0 text-brand-icon" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">
                      {project.name}
                    </span>
                    {project.description ? (
                      <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                        {project.description}
                      </span>
                    ) : null}
                  </span>
                  <Badge variant="secondary">
                    {followsOwner ? "Follows agent" : "Linked"}
                  </Badge>
                </div>
              ))}
            </div>
          ) : (
            <div className="rounded-lg border border-dashed p-6 text-center">
              <p className="text-sm font-medium">No project association</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Open Project Knowledge to add {entityLabel} to the selected
                project.
              </p>
            </div>
          )
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-base font-semibold">Projects</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {singleProject
            ? `Choose the project that owns ${entityLabel}. Selecting another project moves it.`
            : `Choose where ${entityLabel} appears. Removing its final assignment moves it to ${DEFAULT_PROJECT_NAME}.`}
        </p>
      </div>

      {projects.length > 7 ? (
        <div className="relative max-w-md">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search projects..."
            className="pl-9"
          />
        </div>
      ) : null}

      {projectIds === null && error === null ? (
        <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading projects...
        </div>
      ) : null}

      {error ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
          <p className="text-destructive">{error}</p>
          <Button className="mt-3" size="sm" variant="outline" onClick={() => void refresh()}>Try again</Button>
        </div>
      ) : null}

      {projectIds !== null && error === null ? (
        singleProject ? (
          <RadioGroup
            value={projectIds[0]}
            onValueChange={(projectId) => void toggleProject(projectId, true)}
            className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card gap-0"
          >
            {selectionRows}
            {visibleProjects.length === 0 ? <p className="px-4 py-10 text-center text-sm text-muted-foreground">No projects found.</p> : null}
          </RadioGroup>
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
            {selectionRows}
            {visibleProjects.length === 0 ? <p className="px-4 py-10 text-center text-sm text-muted-foreground">No projects found.</p> : null}
          </div>
        )
      ) : null}
    </div>
  );
}

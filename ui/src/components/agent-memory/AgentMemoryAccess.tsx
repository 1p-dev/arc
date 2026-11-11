import { useId, useMemo, type ReactNode } from "react";
import { ArrowUpRight, Brain, FolderKanban, Lock } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useProject } from "@/contexts/ProjectContext";
import {
  type ContextConnectionMemoryItem,
  type ContextConnectionLinkPolicy,
  useContextConnectionsInspect,
} from "@/gateway/contextConnectionsApi";
import { projectKnowledgeRoute } from "@/lib/project-routes";
import { useMemorySystemList } from "@/monitors/hooks";
import type {
  AccessAgentEntry,
  MemorySystemRow,
} from "@/monitors/memory-systems";

/** A Memory Space's row on its group's one surface (`SECTION_LIST_CLASS` draws the hairlines). */
const ROW = "flex min-h-11 flex-wrap items-center gap-2 px-4 py-2";
/** What a group says when it has no rows, as a row of the same surface. */
const EMPTY_ROW = "px-4 py-3 text-sm text-muted-foreground";

function policyLabel(policy: ContextConnectionLinkPolicy | undefined): string {
  return policy === "manage" ? "Use and update" : "Use as knowledge";
}

function flattenProjectMemories(
  pages: Array<{ items: Array<{ entityType: string }> }> | undefined,
): ContextConnectionMemoryItem[] {
  const memories = new Map<string, ContextConnectionMemoryItem>();
  for (const page of pages ?? []) {
    for (const item of page.items) {
      if (item.entityType !== "memory") continue;
      const memory = item as ContextConnectionMemoryItem;
      if (memory.global) continue;
      memories.set(memory.id, memory);
    }
  }
  return [...memories.values()];
}

function accessSummary(entry: AccessAgentEntry | undefined): string[] {
  if (!entry) return [];
  return [
    ...(entry.r ? ["Read"] : []),
    ...(entry.w ? ["Write"] : []),
    ...(entry.s ? ["Search"] : []),
  ];
}

/**
 * Settings -> Memory on the agent page: which Memory Spaces the agent reads,
 * in one section on the page frame. The section's header counts them; under
 * it each source (the agent's own space, Global Memory, the selected project's
 * knowledge, and older direct links when there are any) is a heading with its
 * rows on one surface. Nothing here is edited: each source is managed where
 * it lives, so there is nothing to save.
 */
export function AgentMemoryAccess({ agentId }: { agentId: string }) {
  const headingId = useId();
  const navigate = useNavigate();
  const systems = useMemorySystemList();
  const {
    enabled,
    ready,
    allProjects,
    scopeProjectId,
    selectedProject,
  } = useProject();
  const concreteProjectReady =
    enabled && ready && !allProjects && scopeProjectId !== undefined;
  const projectsUnavailable = ready && !enabled;
  const projectQuery = useContextConnectionsInspect(
    {
      project: scopeProjectId ?? "",
      kind: "memory_spaces",
      membership: "linked",
      limit: 50,
    },
    { enabled: concreteProjectReady },
  );

  const primary = useMemo(
    () =>
      systems.find(
        (system) =>
          system.space_kind === "agent" &&
          system.owner_agent_id === agentId,
      ) ?? null,
    [agentId, systems],
  );
  const projectMemories = useMemo(
    () => flattenProjectMemories(projectQuery.data?.pages),
    [projectQuery.data],
  );
  const globalMemories = useMemo(
    () => systems.filter((system) => system.global_access?.enabled === true),
    [systems],
  );
  const legacyDirect = useMemo(
    () =>
      systems.flatMap((system) => {
        if (system.slug === primary?.slug) return [];
        const entry = system.access_json.agents[agentId];
        const owner = system.access_json.owners.includes(agentId);
        if (!entry && !owner) return [];
        return [{ system, entry, owner }];
      }),
    [agentId, primary?.slug, systems],
  );

  const showProject = projectsUnavailable || concreteProjectReady;
  // Every space the agent reaches in this view, each once: a space reached two
  // ways (global and also named) is still one space.
  const reachable = new Set<string>([
    ...(primary ? [primary.slug] : []),
    ...globalMemories.map((memory) => memory.slug),
    ...(concreteProjectReady ? projectMemories.map((memory) => memory.id) : []),
    ...legacyDirect.map(({ system }) => system.slug),
  ]).size;

  return (
    <section aria-labelledby={headingId} data-testid="agent-memory" className="space-y-8">
      <SectionHeader
        headingId={headingId}
        title="Memory"
        count={<SectionCount value={reachable} label={reachable === 1 ? "Memory Space" : "Memory Spaces"} />}
        description="The Memory Spaces this agent remembers with. Its own goes with it everywhere; the rest come from Global Memory and the selected project."
      />

      <MemoryGroup
        title="Its own Memory Space"
        note="Follows the agent"
        description="Goes with the agent into every project, and is not shared or managed separately."
      >
        {primary ? (
          <MemoryName system={primary} />
        ) : (
          <p className={EMPTY_ROW}>This agent has no Memory Space of its own.</p>
        )}
      </MemoryGroup>

      <MemoryGroup
        title="Global Memory"
        note="Every agent"
        description="Read by every agent in every project. Each one is turned on from its Memory Space's Access tab."
      >
        {globalMemories.length > 0 ? (
          globalMemories.map((memory) => (
            <div key={memory.slug} className={ROW}>
              <Brain className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-sm font-medium">
                {memory.title ?? memory.slug}
              </span>
              <Badge variant="secondary">
                {policyLabel(memory.global_access?.linkPolicy)}
              </Badge>
            </div>
          ))
        ) : (
          <p className={EMPTY_ROW}>No Memory Space is shared with every agent.</p>
        )}
      </MemoryGroup>

      {showProject ? (
        <MemoryGroup
          title="Project knowledge"
          note={selectedProject?.name ?? "Selected project"}
          description="Shared with every agent in the selected project, from that project's Knowledge settings."
          action={
            concreteProjectReady ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 shrink-0 gap-1.5 text-xs [@media(pointer:coarse)]:min-h-[44px]"
                onClick={() => navigate(projectKnowledgeRoute("memory-spaces"))}
              >
                Open Project Knowledge
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            ) : null
          }
        >
          {!enabled ? (
            <p className={EMPTY_ROW}>Projects are not available on this runtime.</p>
          ) : projectQuery.isPending ? (
            <p className={EMPTY_ROW} role="status">Loading project knowledge…</p>
          ) : projectQuery.isError ? (
            <p className="px-4 py-3 text-sm text-destructive">Project knowledge could not be loaded.</p>
          ) : projectMemories.length > 0 ? (
            <>
              {projectMemories.map((memory) => (
                <div key={memory.id} className={ROW}>
                  <FolderKanban className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">
                    {memory.name}
                  </span>
                  <Badge variant="secondary">
                    {policyLabel(memory.linkPolicy)}
                  </Badge>
                </div>
              ))}
              {projectQuery.hasNextPage ? (
                <p className="px-4 py-2 text-xs text-muted-foreground">
                  Open Project Knowledge for the full list.
                </p>
              ) : null}
            </>
          ) : (
            <p className={EMPTY_ROW}>No shared Memory Space is linked to this project.</p>
          )}
        </MemoryGroup>
      ) : null}

      {legacyDirect.length > 0 ? (
        <MemoryGroup
          title="Older direct links"
          note="Kept for older setups"
          description="Access given straight to this agent before Project Knowledge. New sharing goes through Project Knowledge or Global Memory."
        >
          {legacyDirect.map(({ system, entry, owner }) => {
            const permissions = accessSummary(entry);
            return (
              <div
                key={system.slug}
                className="flex min-h-14 flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center"
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    {system.title ?? system.slug}
                    {owner ? <Lock className="h-3.5 w-3.5" aria-hidden="true" /> : null}
                  </span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {owner ? "Listed as an owner" : "Given access by name"}
                  </span>
                </span>
                <span className="flex flex-wrap gap-1">
                  {(permissions.length > 0 ? permissions : ["No access"]).map(
                    (permission) => (
                      <Badge key={permission} variant="outline">
                        {permission}
                      </Badge>
                    ),
                  )}
                </span>
              </div>
            );
          })}
        </MemoryGroup>
      ) : null}
    </section>
  );
}

/**
 * One source of memory under the section's header: a heading with a muted
 * note beside it and one line under it, then its rows on one surface. The
 * group itself draws nothing, so the rows' surface is the only container.
 */
function MemoryGroup({
  title,
  note,
  description,
  action,
  children,
}: {
  title: string;
  note: string;
  description: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} data-memory-group className="space-y-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <h3 id={headingId} className="text-base font-semibold text-foreground">{title}</h3>
            <span className="text-sm text-muted-foreground">{note}</span>
          </div>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>
        {action}
      </div>
      <div data-memory-rows className={SECTION_LIST_CLASS}>{children}</div>
    </section>
  );
}

function MemoryName({ system }: { system: MemorySystemRow }) {
  return (
    <div className="flex min-h-11 items-center gap-3 px-4 py-2">
      <Brain className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
      <span className="min-w-0">
        <span className="block truncate text-sm font-medium">
          {system.title ?? system.slug}
        </span>
        <span className="block truncate text-xs text-muted-foreground">
          {system.slug}
        </span>
      </span>
    </div>
  );
}

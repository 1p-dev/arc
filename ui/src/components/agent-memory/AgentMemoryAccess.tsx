import { useMemo, type ReactNode } from "react";
import { ArrowUpRight, Brain, FolderKanban, Lock } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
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

/**
 * A memory row in a scope card: flat on the card, with a hairline between rows
 * and never a box of its own (ui-surfaces, lists of rows).
 */
const ROW =
  "flex min-h-11 flex-wrap items-center gap-2 border-t border-border py-2 first:border-t-0";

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

export function AgentMemoryAccess({ agentId }: { agentId: string }) {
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

  return (
    <div className="space-y-5">
      <div className="flex items-start gap-3">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-sidebar-accent">
          <Brain className="h-5 w-5 text-brand-icon" />
        </span>
        <div className="min-w-0">
          <h3 className="text-base font-semibold">Effective memory scope</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Memory follows the agent and, in a single-project view, the selected
            project. Direct links below are kept only for compatibility with
            older setups.
          </p>
        </div>
      </div>

      <ScopeCard
        title="Primary Memory Space"
        badge="Follows agent"
        description="This space follows the agent into every project. It is not managed separately."
      >
        {primary ? (
          <MemoryName system={primary} />
        ) : (
          <p className="text-sm text-muted-foreground">
            No primary Memory Space is registered for this agent.
          </p>
        )}
      </ScopeCard>

      <ScopeCard
        title="Global Memory"
        badge="All agents"
        description="Global Memory Spaces apply regardless of project and are managed from each Memory Space's Access tab."
      >
        {globalMemories.length > 0 ? (
          <div>
            {globalMemories.map((memory) => (
              <div key={memory.slug} className={ROW}>
                <Brain className="h-4 w-4 shrink-0 text-brand-icon" />
                <span className="min-w-0 flex-1 truncate text-sm font-medium">
                  {memory.title ?? memory.slug}
                </span>
                <Badge variant="secondary">
                  {policyLabel(memory.global_access?.linkPolicy)}
                </Badge>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            No Global Memory Spaces are enabled.
          </p>
        )}
      </ScopeCard>

      {projectsUnavailable || concreteProjectReady ? (
        <ScopeCard
          title="Project knowledge"
          badge={selectedProject?.name ?? "Selected project"}
          description="Shared Memory Spaces come from the selected project's Knowledge settings."
          action={
            concreteProjectReady ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 shrink-0 text-xs [@media(pointer:coarse)]:min-h-[44px]"
                onClick={() => navigate(projectKnowledgeRoute("memory-spaces"))}
              >
                Open Project Knowledge
                <ArrowUpRight className="h-4 w-4" />
              </Button>
            ) : null
          }
        >
          {!enabled ? (
            <p className="text-sm text-muted-foreground">
              Projects are not available on this runtime.
            </p>
          ) : projectQuery.isPending ? (
            <p className="text-sm text-muted-foreground" role="status">
              Loading project knowledge…
            </p>
          ) : projectQuery.isError ? (
            <p className="text-sm text-destructive">
              Project knowledge could not be loaded.
            </p>
          ) : projectMemories.length > 0 ? (
            <div>
              {projectMemories.map((memory) => (
                <div key={memory.id} className={ROW}>
                  <FolderKanban className="h-4 w-4 shrink-0 text-brand-icon" />
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">
                    {memory.name}
                  </span>
                  <Badge variant="secondary">
                    {policyLabel(memory.linkPolicy)}
                  </Badge>
                </div>
              ))}
              {projectQuery.hasNextPage ? (
                <p className="pt-2 text-xs text-muted-foreground">
                  Open Project Knowledge for the full list.
                </p>
              ) : null}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              No shared Memory Spaces are linked to this project.
            </p>
          )}
        </ScopeCard>
      ) : null}

      <ScopeCard
        title="Legacy direct links"
        badge="Compatibility only"
        description="Existing named access rows are preserved for older integrations. New memory scope is managed through Project Knowledge or Global Memory."
      >
        {legacyDirect.length > 0 ? (
          <div>
            {legacyDirect.map(({ system, entry, owner }) => {
              const permissions = accessSummary(entry);
              return (
                <div
                  key={system.slug}
                  className="flex min-h-14 flex-col gap-2 border-t border-border py-3 first:border-t-0 sm:flex-row sm:items-center"
                >
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2 text-sm font-medium">
                      {system.title ?? system.slug}
                      {owner ? <Lock className="h-3.5 w-3.5" /> : null}
                    </span>
                    <span className="mt-0.5 block text-xs text-muted-foreground">
                      {owner ? "Legacy owner metadata" : "Legacy named access"}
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
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            No legacy direct links are stored for this agent.
          </p>
        )}
      </ScopeCard>
    </div>
  );
}

function ScopeCard({
  title,
  badge,
  description,
  action,
  children,
}: {
  title: string;
  badge: string;
  description: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card className="rounded-xl p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-semibold">{title}</h4>
            <Badge variant="secondary">{badge}</Badge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{description}</p>
        </div>
        {action}
      </div>
      <div className="mt-3">{children}</div>
    </Card>
  );
}

function MemoryName({ system }: { system: MemorySystemRow }) {
  return (
    <div className="flex min-h-11 items-center gap-3 py-2">
      <Brain className="h-4 w-4 shrink-0 text-brand-icon" />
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

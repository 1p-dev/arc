// Flow triggers panel for the Scheduled Tasks (/cron) page.
//
// Surfaces cron-kind trigger subscriptions declared inside flow files
// so operators stop asking "my flow is firing, why isn't it in this
// list?". Read-only here -- each row is a link into the Flows Library
// tab (with the specific flow auto-expanded). All mutation (enable /
// disable / test-fire) lives on the Flows page.

import { Link } from "react-router-dom";
import { ChevronRight, ExternalLink, Workflow } from "lucide-react";
import { useMemo } from "react";
import { useProject } from "@/contexts/ProjectContext";
import { useFlows } from "@/hooks/useFlows";
import { isEntityInProject, useProjectLinksState } from "@/hooks/useProjectLinks";
import { cn } from "@/lib/utils";
import { SCHEDULED_CARD, SCHEDULED_HEADER_ROW, SCHEDULED_ROW } from "./scheduled-styles";

function flowKey(flow: { workspaceId: string; name: string }): string {
  return `${flow.workspaceId}::${flow.name}`;
}

/** The trigger rows' columns, the job rows' rhythm: tile, flow, schedule, next, last, fires. */
const TRIGGER_GRID =
  "grid grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 md:grid-cols-[2rem_minmax(10rem,1.2fr)_minmax(8rem,1fr)_5rem_5rem_3rem_1rem] md:gap-x-4";

function formatRelative(ms: number | undefined | null): string {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  if (diff < 0) {
    const f = Math.abs(diff);
    const s = Math.floor(f / 1000);
    if (s < 60) return `in ${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `in ${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `in ${h}h`;
    return `in ${Math.floor(h / 24)}d`;
  }
  const s = Math.floor(diff / 1000);
  if (s < 45) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export default function FlowTriggersSection() {
  const { ready } = useProject();
  if (!ready) return null;
  return <ResolvedFlowTriggersSection />;
}

function ResolvedFlowTriggersSection() {
  const { flows } = useFlows();
  const {
    enabled: projectsEnabled,
    allProjects: contextAllProjects,
    scopeProjectId,
  } = useProject();
  const allProjects = projectsEnabled && contextAllProjects;
  const {
    membership: projectLinks,
    ready: projectLinksReady,
  } = useProjectLinksState("flow");
  const scopedFlows = useMemo(() => {
    if (scopeProjectId === undefined) return flows;
    if (!projectLinksReady || projectLinks === null) return [];
    return flows.filter((flow) =>
      isEntityInProject(projectLinks, flowKey(flow), scopeProjectId));
  }, [flows, projectLinks, projectLinksReady, scopeProjectId]);

  // Flatten: one row per ACTIVE cron trigger per flow. Disabled / draft
  // subs live on the Flows page; this panel is a discovery aid, not the
  // management surface, so we only surface what's actually firing.
  const rows = scopedFlows.flatMap((f) =>
    f.triggers
      .filter((t) => t.type === "cron" && t.state === "active")
      .map((t) => ({
        flowName: f.name,
        workspaceId: f.workspaceId,
        workspaceName: f.workspaceName,
        description: f.description,
        sub: t,
      })),
  );

  if (rows.length === 0) return null;

  return (
    <section aria-labelledby="flow-triggers-heading" className="w-full">
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 px-1">
        <div className="min-w-0">
          <h2 id="flow-triggers-heading" className="text-base font-semibold text-foreground">Flow triggers</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Schedules declared inside flows. They are changed on the Flows page.
          </p>
        </div>
        <Link
          to={allProjects ? "/manage/flows/library?scope=all" : "/manage/flows/library"}
          className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-full bg-card px-3 text-xs font-medium text-foreground shadow-surface transition-colors hover:bg-accent"
        >
          Open library
          <ExternalLink aria-hidden className="h-3.5 w-3.5" />
        </Link>
      </div>

      <div className={SCHEDULED_CARD}>
        <div aria-hidden className={cn(TRIGGER_GRID, SCHEDULED_HEADER_ROW)}>
          <span />
          <span>Flow</span>
          <span>Schedule</span>
          <span className="text-right">Next</span>
          <span className="text-right">Last</span>
          <span className="text-right">Fires</span>
          <span />
        </div>
        <ul aria-label="Flow triggers">
          {rows.map((r) => {
            const schedule = (r.sub.declaration.schedule as string | undefined) ?? "—";
            const params = new URLSearchParams({
              flow: r.flowName,
              ws: r.workspaceId,
            });
            if (allProjects) params.set("scope", "all");
            const href = `/manage/flows/library?${params.toString()}`;
            return (
              <li
                key={r.sub.subscriptionId}
                className={cn(TRIGGER_GRID, SCHEDULED_ROW)}
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-[hsl(var(--flow)/0.12)] text-[hsl(var(--flow))]">
                  <Workflow aria-hidden className="h-4 w-4" />
                </span>
                <div className="min-w-0">
                  <Link
                    to={href}
                    className="block truncate text-sm font-semibold text-foreground after:absolute after:inset-0 after:rounded-[inherit] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                  >
                    {r.flowName}
                  </Link>
                  <div className="mt-0.5 truncate text-xs text-muted-foreground">
                    {r.workspaceName}
                    {r.description ? ` · ${r.description}` : ""}
                  </div>
                </div>
                <div className="col-span-2 col-start-2 row-start-2 flex min-w-0 items-center gap-1.5 font-mono text-xs text-foreground md:col-span-1 md:col-start-3 md:row-start-1">
                  <span className="truncate">{schedule}</span>
                  {r.sub.lastError ? (
                    <span className="shrink-0 font-sans text-destructive" title={r.sub.lastError}>
                      Error
                    </span>
                  ) : null}
                </div>
                <div className="whitespace-nowrap text-right text-sm tabular-nums text-foreground">
                  {formatRelative(r.sub.nextFireAt)}
                </div>
                <div className="hidden whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground md:block">
                  {formatRelative(r.sub.lastFiredAt)}
                </div>
                <div className="hidden text-right text-xs tabular-nums text-muted-foreground md:block">
                  {r.sub.fireCount}
                </div>
                <ChevronRight aria-hidden className="hidden h-4 w-4 justify-self-end text-muted-foreground md:block" />
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

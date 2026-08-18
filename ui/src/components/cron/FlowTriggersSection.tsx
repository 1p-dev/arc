// Flow triggers panel for the Scheduled Tasks (/cron) page.
//
// Surfaces cron-kind trigger subscriptions declared inside flow files
// so operators stop asking "my flow is firing, why isn't it in this
// list?". Read-only here -- each row is a link into the Flows Library
// tab (with the specific flow auto-expanded). All mutation (enable /
// disable / test-fire) lives on the Flows page.

import { Link } from "react-router-dom";
import { ExternalLink, Workflow } from "lucide-react";
import { useMemo } from "react";
import { useProject } from "@/contexts/ProjectContext";
import { useFlows } from "@/hooks/useFlows";
import { isEntityInProject, useProjectLinksState } from "@/hooks/useProjectLinks";

function flowKey(flow: { workspaceId: string; name: string }): string {
  return `${flow.workspaceId}::${flow.name}`;
}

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
    <div className="mt-8 space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <span className="inline-flex w-9 h-9 rounded-full bg-brand-icon/10 items-center justify-center shrink-0">
            <Workflow className="w-4 h-4 text-brand-icon" strokeWidth={2.25} />
          </span>
          <div className="min-w-0">
            <h2 className="text-[15px] font-bold text-foreground leading-tight">Flow triggers</h2>
            <p className="text-[12px] text-muted-foreground leading-snug mt-0.5">
              Cron declarations inside flow files · managed on the Flows page
            </p>
          </div>
        </div>
        <Link
          to={allProjects ? "/manage/flows/library?scope=all" : "/manage/flows/library"}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-brand-icon/10 text-brand-icon text-[12px] font-semibold hover:bg-brand-icon/20 transition-colors"
        >
          Open library
          <ExternalLink className="w-3.5 h-3.5" />
        </Link>
      </div>

      <div className="overflow-x-auto rounded-lg border border-border bg-card shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.12)]">
        <table className="w-full min-w-[680px] text-sm">
          <thead className="bg-muted/50 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
            <tr>
              <th className="text-left px-4 py-3">Flow</th>
              <th className="text-left px-4 py-3">Schedule</th>
              <th className="text-left px-4 py-3">Next fire</th>
              <th className="text-left px-4 py-3">Last fired</th>
              <th className="text-left px-4 py-3">Fires</th>
              <th className="w-10 px-2 py-3"></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const schedule = (r.sub.declaration.schedule as string | undefined) ?? "—";
              const params = new URLSearchParams({
                flow: r.flowName,
                ws: r.workspaceId,
              });
              if (allProjects) params.set("scope", "all");
              const href = `/manage/flows/library?${params.toString()}`;
              return (
                <tr key={r.sub.subscriptionId} className="border-t border-border hover:bg-muted/40 transition-colors">
                  <td className="px-4 py-4">
                    <Link to={href} className="block">
                      <div className="text-[14px] font-bold text-foreground truncate max-w-[280px] leading-tight">{r.flowName}</div>
                      <div className="text-[12px] leading-snug text-muted-foreground truncate max-w-[280px] mt-0.5">
                        {r.workspaceName}
                        {r.description ? ` · ${r.description}` : ""}
                      </div>
                    </Link>
                  </td>
                  <td className="px-4 py-4 font-mono text-[12px] text-foreground">
                    {schedule}
                    {r.sub.lastError && (
                      <span className="ml-1.5 text-[11px] text-destructive" title={r.sub.lastError}>
                        !
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-4 text-muted-foreground whitespace-nowrap text-[12px] tabular-nums">
                    {formatRelative(r.sub.nextFireAt)}
                  </td>
                  <td className="px-4 py-4 text-muted-foreground whitespace-nowrap text-[12px] tabular-nums">
                    {formatRelative(r.sub.lastFiredAt)}
                  </td>
                  <td className="px-4 py-4">
                    <span className="inline-flex items-center justify-center min-w-[28px] h-6 px-2 rounded-full bg-muted text-foreground text-[12px] font-bold tabular-nums">
                      {r.sub.fireCount}
                    </span>
                  </td>
                  <td className="px-2 py-4 text-right">
                    <Link
                      to={href}
                      className="inline-flex items-center justify-center w-9 h-9 rounded-full bg-brand-icon/10 text-brand-icon hover:bg-brand-icon/20 transition-colors"
                      title="Open in Flows library"
                    >
                      <ExternalLink className="w-4 h-4" />
                    </Link>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

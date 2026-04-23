// Flow triggers panel for the Scheduled Tasks (/cron) page.
//
// Surfaces cron-kind trigger subscriptions declared inside flow files
// so operators stop asking "my flow is firing, why isn't it in this
// list?". Read-only here -- each row is a link into the Flows Library
// tab (with the specific flow auto-expanded). All mutation (enable /
// disable / test-fire) lives on the Flows page.

import { Link } from "react-router-dom";
import { ExternalLink, Workflow } from "lucide-react";
import { useFlows } from "@/hooks/useFlows";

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
  const { flows } = useFlows();

  // Flatten: one row per ACTIVE cron trigger per flow. Disabled / draft
  // subs live on the Flows page; this panel is a discovery aid, not the
  // management surface, so we only surface what's actually firing.
  const rows = flows.flatMap((f) =>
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
    <div className="mt-8 space-y-2">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Workflow className="w-3.5 h-3.5 text-muted-foreground" />
          <h2 className="text-sm font-medium">Flow triggers</h2>
          <span className="text-xs text-muted-foreground">
            cron declarations inside flow files · managed on the Flows page
          </span>
        </div>
        <Link
          to="/manage/flows/library"
          className="text-xs text-muted-foreground hover:text-foreground inline-flex items-center gap-1"
        >
          Open library
          <ExternalLink className="w-3 h-3" />
        </Link>
      </div>

      <div className="overflow-hidden rounded-md border bg-card">
        <table className="w-full text-sm">
          <thead className="bg-muted/40 text-[11px] uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="text-left font-medium px-2 py-1.5">Flow</th>
              <th className="text-left font-medium px-2 py-1.5">Schedule</th>
              <th className="text-left font-medium px-2 py-1.5">Next fire</th>
              <th className="text-left font-medium px-2 py-1.5">Last fired</th>
              <th className="text-left font-medium px-2 py-1.5">Fires</th>
              <th className="w-10 px-2 py-1.5"></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const schedule = (r.sub.declaration.schedule as string | undefined) ?? "—";
              const params = new URLSearchParams({
                flow: r.flowName,
                ws: r.workspaceId,
              });
              const href = `/manage/flows/library?${params.toString()}`;
              return (
                <tr key={r.sub.subscriptionId} className="border-t hover:bg-muted/30 transition-colors">
                  <td className="px-2 py-1.5 font-medium">
                    <Link to={href} className="hover:underline">
                      <div className="leading-tight truncate max-w-[260px]">{r.flowName}</div>
                      <div className="text-[11px] leading-tight text-muted-foreground truncate max-w-[260px]">
                        {r.workspaceName}
                        {r.description ? ` · ${r.description}` : ""}
                      </div>
                    </Link>
                  </td>
                  <td className="px-2 py-1.5 font-mono text-[12px]">
                    {schedule}
                    {r.sub.lastError && (
                      <span className="ml-1.5 text-[11px] text-rose-600" title={r.sub.lastError}>
                        !
                      </span>
                    )}
                  </td>
                  <td className="px-2 py-1.5 text-muted-foreground whitespace-nowrap text-[12px]">
                    {formatRelative(r.sub.nextFireAt)}
                  </td>
                  <td className="px-2 py-1.5 text-muted-foreground whitespace-nowrap text-[12px]">
                    {formatRelative(r.sub.lastFiredAt)}
                  </td>
                  <td className="px-2 py-1.5 text-muted-foreground tabular-nums text-[12px]">
                    {r.sub.fireCount}
                  </td>
                  <td className="px-2 py-1.5 text-right">
                    <Link
                      to={href}
                      className="inline-flex items-center justify-center w-7 h-7 rounded hover:bg-muted"
                      title="Open in Flows library"
                    >
                      <ExternalLink className="w-3.5 h-3.5 text-muted-foreground" />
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

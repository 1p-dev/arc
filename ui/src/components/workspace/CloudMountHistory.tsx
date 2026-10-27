import { Check, Loader2, RefreshCw, X } from "lucide-react";
import type { MountSyncRun } from "@/gateway/jobsApi";
import { formatRelative } from "@/lib/automations";
import { formatBytes } from "@/lib/bytes";

function formatDuration(ms?: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const secs = Math.round(ms / 1000);
  if (secs < 90) return `${secs}s`;
  return `${Math.round(secs / 60)}m`;
}

function RunIcon({ run }: { run: MountSyncRun }) {
  if (run.status === "running") return <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />;
  if (run.status === "done") return <Check className="h-3.5 w-3.5 text-[hsl(var(--status-done))]" />;
  if (run.status === "unknown" || run.errorKind === "collision") {
    return <RefreshCw className="h-3.5 w-3.5 text-muted-foreground" />;
  }
  return <X className="h-3.5 w-3.5 text-destructive" />;
}

function runWords(run: MountSyncRun): { text: string; tone: string } {
  if (run.status === "running") return { text: "In progress…", tone: "text-muted-foreground" };
  if (run.status === "unknown") return { text: run.friendlyError ?? "Finished, result unconfirmed", tone: "text-muted-foreground" };
  if (run.status === "failed") {
    return { text: run.friendlyError ?? "Failed.", tone: run.errorKind === "collision" ? "text-muted-foreground" : "text-destructive" };
  }
  // Show 0 B too: a run that moved nothing is exactly what you want to see,
  // and hiding it made a sync that transferred nothing look like one that worked.
  const moved = typeof run.bytesTransferred === "number" ? ` · ${formatBytes(run.bytesTransferred)}` : "";
  const took = run.durationMs ? ` · ${formatDuration(run.durationMs)}` : "";
  return { text: `Synced${moved}${took}`, tone: "text-foreground" };
}

/** A synced folder's last runs, under its row in the text column. */
export function CloudMountHistory({ runs, loading }: { runs: MountSyncRun[] | null; loading: boolean }) {
  return (
    <div data-cloud-mount-history className="mt-3 space-y-1.5">
      <div className="text-xs font-medium text-muted-foreground">Recent syncs</div>
      {loading ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Loading…
        </div>
      ) : (runs ?? []).length === 0 ? (
        <div className="text-xs text-muted-foreground">No syncs recorded yet.</div>
      ) : (
        <ul className="space-y-1">
          {(runs ?? []).map((run) => {
            const at = Date.parse(run.startedAt);
            const ago = Number.isFinite(at) ? formatRelative(at, Date.now()) : run.startedAt;
            const words = runWords(run);
            return (
              <li key={run.id} className="flex items-center gap-2 text-xs" title={run.detail}>
                <RunIcon run={run} />
                <span className="w-20 shrink-0 tabular-nums text-muted-foreground">{ago}</span>
                <span className={`min-w-0 truncate ${words.tone}`}>{words.text}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

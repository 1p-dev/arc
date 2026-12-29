import { ArrowDownToLine, ArrowLeftRight, ArrowUpFromLine, History, Loader2, RefreshCw, RotateCcw, Unlink } from "lucide-react";
import type { MountSyncProgress, MountSyncRun, WorkspaceMountPoint, WorkspaceRemote } from "@/gateway/jobsApi";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { Button } from "@/components/ui/button";
import { RUN_TABLE_ROW_HOVER } from "@/components/dashboard/run-table-grid";
import { providerLabel } from "@/components/workspace/cloudMountPaths";
import { storageGlyph } from "@/components/workspace/storage-glyphs";
import { CloudMountHistory } from "@/components/workspace/CloudMountHistory";
import {
  MOUNT_DIRECTION_LABEL,
  mountFailureLine,
  mountFolderName,
  mountStatus,
  type MountStatusTone,
} from "@/components/workspace/cloud-mount-status";
import { formatBytes } from "@/lib/bytes";
import { cn } from "@/lib/utils";

const DIRECTION_ICON = { bisync: ArrowLeftRight, pull: ArrowDownToLine, push: ArrowUpFromLine } as const;

const STATUS_TEXT: Record<MountStatusTone, string> = {
  done: "text-[hsl(var(--tone-success-fg))]",
  running: "text-muted-foreground",
  failed: "text-destructive",
  quiet: "text-muted-foreground",
};

const STATUS_DOT: Record<Exclude<MountStatusTone, "running">, string> = {
  done: "bg-[hsl(var(--status-done))]",
  failed: "bg-destructive",
  quiet: "bg-muted-foreground/50",
};

function formatEta(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 90) return `${mins}m`;
  return `${(seconds / 3600).toFixed(1)}h`;
}

function ProgressLines({ progress }: { progress: MountSyncProgress }) {
  const s = progress.stats;
  return (
    <div className="mt-2 space-y-1 text-xs text-muted-foreground">
      <div className="flex items-center gap-2">
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
        {progress.liveStatsAvailable === false ? (
          <span>Files are syncing in the background. Final totals appear when finished.</span>
        ) : s ? (
          <span className="truncate tabular-nums">
            {s.transfers ?? 0}{s.totalTransfers ? `/${s.totalTransfers}` : ""} files
            {" · "}
            {formatBytes(s.bytes ?? 0)}{typeof s.totalBytes === "number" && s.totalBytes > 0 ? ` of ${formatBytes(s.totalBytes)}` : ""}
            {typeof s.speed === "number" && s.speed > 0 ? ` · ${formatBytes(s.speed)}/s` : ""}
            {typeof s.eta === "number" && s.eta > 0 ? ` · ~${formatEta(s.eta)} left` : ""}
            {typeof s.checks === "number" && s.checks > 0 ? ` · ${s.checks.toLocaleString()} checked` : ""}
          </span>
        ) : (
          <span>Starting…</span>
        )}
      </div>
      {(s?.transferring ?? []).filter((t) => t.name).map((t) => (
        <div key={t.name} className="flex items-center gap-2 pl-[22px]">
          <span className="truncate" title={t.name}>{t.name}</span>
          {typeof t.percentage === "number" && <span className="shrink-0 tabular-nums">{t.percentage}%</span>}
        </div>
      ))}
    </div>
  );
}

export interface CloudMountRowProps {
  mount: WorkspaceMountPoint;
  remote: WorkspaceRemote | undefined;
  progress: MountSyncProgress | undefined;
  syncing: boolean;
  busy: boolean;
  history: { open: boolean; runs: MountSyncRun[] | null; loading: boolean };
  onSync: () => void;
  onToggleHistory: () => void;
  onFullResync: () => void;
  onDetach: () => void;
  /** Opens the folder's local copy in the Files tab. */
  onOpenFolder?: (localSubPath: string) => void;
}

/**
 * One synced cloud folder, in the Dashboard's row style (private-repo/1p/plans/ui-shell/
 * B72, B73): the service's mark in a tile, the folder's name, then the
 * account, the direction and where the last sync stands in one muted line.
 * Sync now is the row's one button; history, full resync and detach are in
 * its menu. A failure's sentence, live progress and the history open under
 * the text column.
 */
export function CloudMountRow({
  mount,
  remote,
  progress,
  syncing,
  busy,
  history,
  onSync,
  onToggleHistory,
  onFullResync,
  onDetach,
  onOpenFolder,
}: CloudMountRowProps) {
  const Glyph = remote ? storageGlyph(remote.provider) : null;
  const account = remote ? remote.label || providerLabel(remote.provider) : "Unknown account";
  const name = mountFolderName(mount);
  const status = mountStatus(mount, Date.now());
  const failure = mountFailureLine(mount);
  const DirectionIcon = DIRECTION_ICON[mount.direction];
  const running = mount.lastSync?.status === "running";
  const localPath = `/${mount.localSubPath || ""}`;
  const items: RowAction[] = [
    {
      key: "history",
      label: history.open ? "Hide sync history" : "Sync history",
      icon: History,
      onSelect: onToggleHistory,
    },
    ...(mount.direction === "bisync"
      ? [{ key: "resync", label: "Full resync…", icon: RotateCcw, disabled: busy || running, onSelect: onFullResync }]
      : []),
    { key: "detach", label: "Detach…", icon: Unlink, destructive: true, separatorBefore: true, disabled: busy, onSelect: onDetach },
  ];

  return (
    <li data-cloud-mount-row className={cn(RUN_TABLE_ROW_HOVER, "border-t border-border px-4 py-3 transition-colors first:border-t-0")}>
      <div className="flex items-center gap-3">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-muted">
          {Glyph ? <Glyph className="h-4 w-4" /> : null}
        </span>
        <div className="min-w-0 flex-1">
          {onOpenFolder ? (
            <button
              type="button"
              onClick={() => onOpenFolder(mount.localSubPath)}
              title={`Open ${localPath} in Files`}
              className="block max-w-full truncate text-left text-sm font-semibold text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
            >
              {name}
            </button>
          ) : (
            <span className="block truncate text-sm font-semibold text-foreground" title={localPath}>
              {name}
            </span>
          )}
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            <span className="min-w-0 truncate" title={`${account}:/${mount.remotePath}`}>{account}</span>
            <span aria-hidden>·</span>
            <span className="inline-flex shrink-0 items-center gap-1">
              <DirectionIcon className="h-3 w-3" aria-hidden />
              {MOUNT_DIRECTION_LABEL[mount.direction]}
            </span>
            <span aria-hidden>·</span>
            <span data-cloud-mount-status={status.tone} className={cn("inline-flex shrink-0 items-center gap-1.5", STATUS_TEXT[status.tone])} title={status.title}>
              {status.tone === "running" ? (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
              ) : (
                <span aria-hidden className={cn("h-1.5 w-1.5 rounded-full", STATUS_DOT[status.tone])} />
              )}
              {status.label}
            </span>
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || running}
          onClick={onSync}
          className="h-8 shrink-0 gap-1.5 px-3 text-xs"
          title="Sync the changes since the last sync"
        >
          {syncing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          Sync now
        </Button>
        <RowActionsDropdown items={items} align="end" ariaLabel={`More for ${name}`} />
      </div>
      <div className="pl-11">
        {failure ? (
          <p className={cn("mt-2 truncate text-xs", failure.quiet ? "text-muted-foreground" : "text-destructive")} title={failure.title}>
            {failure.text}
          </p>
        ) : null}
        {progress?.running ? <ProgressLines progress={progress} /> : null}
        {history.open ? <CloudMountHistory runs={history.runs} loading={history.loading} /> : null}
      </div>
    </li>
  );
}

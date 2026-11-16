import { useState } from "react";
import { ClipboardList, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import CodeViewer from "@/components/workspace/CodeViewer";
import { useBackupApi, type AuditListItem } from "@/gateway/backupApi";
import { usePagedList } from "./usePagedList";
import { VirtualRows } from "./VirtualRows";

const PAGE_SIZE = 100;
const ROW_HEIGHT = 40;

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString();
}

export default function AuditPanel() {
  const api = useBackupApi();
  const [reloadKey, setReloadKey] = useState(0);
  const [detail, setDetail] = useState<AuditListItem | null>(null);
  const list = usePagedList<AuditListItem>({
    key: String(reloadKey),
    fetchPage: (cursor) => api.listAudit({ cursor, limit: PAGE_SIZE }),
    itemKey: (entry) => String(entry.id),
  });

  return (
    <div className="space-y-4">
      {/* The page header names the Log tab; this row says what it holds and refreshes it. */}
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          Every backup, restore, move and delete is recorded here{list.total !== null ? ` (${list.total.toLocaleString()} entries)` : ""}.
        </p>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setReloadKey((key) => key + 1)}
          disabled={list.loading}
          className="shrink-0 rounded-full"
          aria-label="Refresh the log"
        >
          <RefreshCw className={`h-4 w-4 ${list.loading ? "animate-spin" : ""}`} aria-hidden="true" />
        </Button>
      </div>
      {list.error ? (
        <div role="alert" className="text-sm text-destructive">{list.error}</div>
      ) : !list.loading && list.items.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border bg-card/40 px-6 py-12 text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-lg bg-sidebar-accent">
            <ClipboardList className="h-6 w-6 text-brand-icon" strokeWidth={1.75} aria-hidden="true" />
          </div>
          <p className="text-sm font-medium text-foreground">Nothing in the log yet</p>
          <p className="mt-1 max-w-sm text-xs text-muted-foreground">Once you create or restore a backup the action will show up here.</p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl bg-card shadow-surface">
          <div className="grid grid-cols-[minmax(9rem,1fr)_minmax(8rem,1fr)_minmax(6rem,1fr)_4.5rem] gap-3 bg-[color-mix(in_srgb,hsl(var(--muted))_40%,hsl(var(--card)))] px-3 py-2.5 text-xs font-medium text-muted-foreground sm:grid-cols-[minmax(9rem,1fr)_minmax(6rem,1fr)_minmax(8rem,1fr)_minmax(6rem,1fr)_4.5rem]" aria-hidden="true">
            <span>When</span>
            <span className="hidden sm:block">Who</span>
            <span>Action</span>
            <span>Target</span>
            <span>Details</span>
          </div>
          <VirtualRows
            items={list.items}
            total={list.total}
            rowHeight={ROW_HEIGHT}
            getKey={(entry) => String(entry.id)}
            hasMore={list.hasMore}
            loadingMore={list.loadingMore}
            onLoadMore={list.loadMore}
            label="Audit log"
            className="max-h-[60vh]"
            renderRow={(entry) => (
              <div className="grid h-full grid-cols-[minmax(9rem,1fr)_minmax(8rem,1fr)_minmax(6rem,1fr)_4.5rem] items-center gap-3 border-t border-border/50 px-3 text-xs sm:grid-cols-[minmax(9rem,1fr)_minmax(6rem,1fr)_minmax(8rem,1fr)_minmax(6rem,1fr)_4.5rem]">
                <span className="truncate whitespace-nowrap text-muted-foreground">{formatDate(entry.at)}</span>
                <span className="hidden truncate sm:block">{entry.actor}</span>
                <span className="truncate font-mono">{entry.action}</span>
                <span className="truncate font-mono" title={entry.targetId}>{entry.targetId}</span>
                {entry.details && Object.keys(entry.details).length > 0 ? (
                  <button
                    type="button"
                    className="text-left text-primary hover:underline"
                    onClick={() => setDetail(entry)}
                    aria-label={`Details of ${entry.action} ${entry.targetId}`}
                  >
                    Details
                  </button>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </div>
            )}
          />
        </div>
      )}

      <Dialog open={!!detail} onOpenChange={(open) => { if (!open) setDetail(null); }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="break-all font-mono text-sm">
              {detail?.action} · {detail?.targetId}
            </DialogTitle>
          </DialogHeader>
          <div className="-mt-2 text-xs text-muted-foreground">{detail ? formatDate(detail.at) : ""}</div>
          <div className="h-[55vh] overflow-hidden rounded-lg bg-[color-mix(in_srgb,hsl(var(--muted))_20%,hsl(var(--card)))] p-2">
            {detail?.details && <CodeViewer content={JSON.stringify(detail.details, null, 2)} mimeType="application/json" />}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

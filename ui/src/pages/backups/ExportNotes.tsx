import { useState } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { describeBackupError, useBackupApi, type ExportNote } from "@/gateway/backupApi";
import { cn } from "@/lib/utils";
import { entityTypeLabel } from "./export-summary";
import { usePagedList } from "./usePagedList";
import { VirtualRows } from "./VirtualRows";

const PAGE_SIZE = 100;
const ROW_HEIGHT = 44;

function noteKey(note: ExportNote): string {
  return note.kind === "skipped" ? `skipped:${note.type}:${note.id}` : `tokenShape:${note.archivePath}`;
}

function NoteRow({ note, first }: { note: ExportNote; first: boolean }) {
  const skipped = note.kind === "skipped";
  const name = skipped ? note.id : note.archivePath;
  return (
    <div className={cn("py-1.5 text-xs", !first && "border-t border-border/50")}>
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 text-muted-foreground">{skipped ? entityTypeLabel(note.type) : "File"}</span>
        <span className="min-w-0 truncate font-mono" title={name}>{name}</span>
      </div>
      <p className="mt-0.5 break-words text-muted-foreground">
        {skipped ? note.reason : "Looked like a password or key; included as it is."}
      </p>
    </div>
  );
}

/**
 * What an export left out, and what it carried but flagged: strings in the
 * customer's own files, uploads or chats that looked like a password or key.
 * The counts are the whole set; the rows come from `backup.export.notes` a
 * page at a time, once the operator opens the list, each with its reason.
 * The runtime lists at most `EXPORT_WARNINGS_LISTED` flagged files and counts
 * the rest.
 */
export function ExportNotes({ exportId, skippedCount, warningCount }: { exportId: string; skippedCount: number; warningCount: number }) {
  const api = useBackupApi();
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);
  const list = usePagedList<ExportNote>({
    key: exportId,
    fetchPage: (cursor) =>
      api.exportNotes({ exportId, cursor, limit: PAGE_SIZE }).catch((err: unknown) => {
        throw new Error(describeBackupError(err));
      }),
    itemKey: noteKey,
    enabled: asked,
  });

  if (skippedCount <= 0 && warningCount <= 0) return null;
  const oneSkipped = skippedCount === 1;
  const oneWarning = warningCount === 1;
  const unlisted = list.total === null || list.hasMore ? 0 : Math.max(0, skippedCount + warningCount - list.total);

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setAsked(true);
      }}
      className={cn(
        "rounded-lg border border-l-4 border-border bg-card px-3 py-2 text-sm",
        skippedCount > 0 ? "border-l-amber-400" : "border-l-blue-400",
      )}
    >
      <p>
        {skippedCount > 0
          ? `${skippedCount.toLocaleString()} ${oneSkipped ? "item was" : "items were"} left out of this backup.`
          : null}
        {skippedCount > 0 && warningCount > 0 ? " " : null}
        {warningCount > 0
          ? `${warningCount.toLocaleString()} ${oneWarning ? "file looked like it contains" : "files looked like they contain"} a password or key; ${oneWarning ? "it was included as it is." : "they were included as they are."}`
          : null}
      </p>
      <CollapsibleTrigger className="group mt-1 inline-flex min-h-8 items-center gap-1 text-xs text-primary hover:underline">
        <ChevronDown className="h-3.5 w-3.5 transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" />
        {skippedCount > 0 ? "Show what and why" : oneWarning ? "Show the file" : "Show the files"}
      </CollapsibleTrigger>
      <CollapsibleContent>
        {list.error ? <p role="alert" className="mt-1 text-xs text-destructive">{list.error}</p> : null}
        {list.loading && list.items.length === 0 ? (
          <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            Loading the list…
          </p>
        ) : list.items.length > 0 ? (
          <VirtualRows
            items={list.items}
            total={list.total}
            rowHeight={ROW_HEIGHT}
            variableHeight
            getKey={noteKey}
            hasMore={list.hasMore}
            loadingMore={list.loadingMore}
            onLoadMore={list.loadMore}
            label="What this backup left out or flagged"
            className="mt-1 max-h-64"
            renderRow={(note, index) => <NoteRow note={note} first={index === 0} />}
          />
        ) : null}
        {unlisted > 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">
            and {unlisted.toLocaleString()} more {unlisted === 1 ? "file" : "files"}, counted but not listed
          </p>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
}

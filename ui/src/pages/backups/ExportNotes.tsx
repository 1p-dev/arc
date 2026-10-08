import { useState } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { describeBackupError, useBackupApi, type ExportNote } from "@/gateway/backupApi";
import { cn } from "@/lib/utils";
import { entityTypeLabel } from "./export-summary";
import { usePagedList } from "./usePagedList";
import { VirtualRows } from "./VirtualRows";
import { noticeClassName } from "@/components/ui/notice";

const PAGE_SIZE = 100;
const ROW_HEIGHT = 44;

function noteKey(note: ExportNote): string {
  return note.kind === "skipped" ? `skipped:${note.type}:${note.id}` : `${note.kind}:${note.archivePath}`;
}

/** What was done with a flagged entry, in plain words. */
function warningWords(note: Exclude<ExportNote, { kind: "skipped" }>): string {
  if (note.kind === "masked") return "Values that looked like a password or key were masked.";
  return note.archivePath.endsWith("/")
    ? "A package with files that look like a password or key; included as it is."
    : "Looked like a password or key; included as it is.";
}

function noteLabel(note: ExportNote): string {
  if (note.kind !== "skipped") return note.archivePath.endsWith("/") ? "Package" : "File";
  // Counts, per store, for a caller who may not read the paths: files left out
  // for their names, and files carried holding text shaped like a credential.
  if (note.type === "secretFiles" || note.type === "flaggedFiles") return "Files";
  // The last note when an export recorded more than it keeps: how many more.
  if (note.type === "more") return "Notes";
  // A whole store left out of a backup without secrets for holding credentials.
  if (note.type === "secretStore") return "Store";
  return note.type === "file" ? "File" : entityTypeLabel(note.type);
}

/** The store a note belongs to, shown above the first of its rows. */
function noteGroup(note: ExportNote | undefined): string | null {
  if (!note) return null;
  if (note.kind === "skipped" && note.type === "more") return null;
  if (note.kind === "skipped" && note.type === "flaggedFiles") return note.id;
  return note.kind === "skipped" ? "Left out" : note.group || null;
}

function NoteRow({ note, previous, first }: { note: ExportNote; previous: ExportNote | undefined; first: boolean }) {
  const skipped = note.kind === "skipped";
  const name = skipped ? note.id : note.archivePath;
  const group = noteGroup(note);
  const newGroup = group !== null && group !== noteGroup(previous);
  return (
    <div className={cn("py-1.5 text-xs", !first && "border-t border-border/50")}>
      {newGroup ? <p className="mb-1 font-medium text-foreground">{group}</p> : null}
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 text-muted-foreground">{noteLabel(note)}</span>
        <span className="min-w-0 truncate font-mono" title={name}>{name}</span>
      </div>
      <p className="mt-0.5 break-words text-muted-foreground">{skipped ? note.reason : warningWords(note)}</p>
    </div>
  );
}

/**
 * What an export left out, and what it flagged: strings in the customer's own
 * files, uploads or chats that looked like a password or key (carried as they
 * are), and the instance's databases whose such values were masked. The counts
 * are the whole set; the rows come from `backup.export.notes` a page at a
 * time, once the operator opens the list, grouped by the store they belong
 * to, each with its reason. The runtime ends a list that holds fewer than the
 * counts with a row saying how many more; to a caller who may not read them,
 * files left out for their names are a count per store.
 */
export function ExportNotes({
  exportId,
  skippedCount,
  warningCount,
  variant = "box",
}: {
  exportId: string;
  skippedCount: number;
  warningCount: number;
  /** `box` under a download's links; `line`, one quiet line, in a list row (Past backups, the sections). */
  variant?: "box" | "line";
}) {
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

  const listContent = (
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
          renderRow={(note, index) => <NoteRow note={note} previous={list.items[index - 1]} first={index === 0} />}
        />
      ) : null}
    </CollapsibleContent>
  );
  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) setAsked(true);
  };

  if (variant === "line") {
    const counts = [
      ...(skippedCount > 0 ? [`${skippedCount.toLocaleString()} ${oneSkipped ? "item" : "items"} left out`] : []),
      ...(warningCount > 0 ? [`${warningCount.toLocaleString()} ${oneWarning ? "file" : "files"} flagged`] : []),
    ];
    return (
      <Collapsible open={open} onOpenChange={onOpenChange} className="text-xs text-muted-foreground">
        <p>
          {counts.join(" · ")}
          {" · "}
          <CollapsibleTrigger className="text-primary hover:underline">{skippedCount > 0 ? "Show what and why" : "Show"}</CollapsibleTrigger>
        </p>
        {listContent}
      </Collapsible>
    );
  }

  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      className={cn(
        noticeClassName({ tone: skippedCount > 0 ? "warning" : "info", accent: true }, false),
        "px-[14px] py-3",
      )}
    >
      <p>
        {skippedCount > 0
          ? `${skippedCount.toLocaleString()} ${oneSkipped ? "item was" : "items were"} left out of this backup.`
          : null}
        {skippedCount > 0 && warningCount > 0 ? " " : null}
        {warningCount > 0
          ? `${warningCount.toLocaleString()} ${oneWarning ? "file looked like it contains" : "files looked like they contain"} a password or key; the list says what was done with ${oneWarning ? "it" : "each"}.`
          : null}
      </p>
      <CollapsibleTrigger className="group mt-1 inline-flex min-h-8 items-center gap-1 text-xs text-primary hover:underline">
        <ChevronDown className="h-3.5 w-3.5 transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" />
        {skippedCount > 0 ? "Show what and why" : oneWarning ? "Show the file" : "Show the files"}
      </CollapsibleTrigger>
      {listContent}
    </Collapsible>
  );
}

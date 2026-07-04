import { useRef } from "react";
import { MoreHorizontal, Pin, Trash2 } from "lucide-react";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import type { NoteEntry } from "@/contexts/useNotes";
import { cn } from "@/lib/utils";

function relTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h`;
  if (ms < 604_800_000) return `${Math.floor(ms / 86_400_000)}d`;
  const date = new Date(iso);
  return date.toLocaleDateString();
}

interface NoteListRowProps {
  note: NoteEntry;
  pinned: boolean;
  /** Popover (compact) sizing vs drawer sizing. */
  compact?: boolean;
  onOpen: () => void;
  onTogglePin?: () => void;
  onDelete: () => void;
}

/**
 * One note row for both the notes drawer and the notes popover — the two
 * used to be near-identical copies. Delete lives in the shared row menu
 * (⋮ dropdown + right-click); the pin toggle stays an inline button.
 */
export function NoteListRow({ note, pinned, compact = false, onOpen, onTogglePin, onDelete }: NoteListRowProps) {
  const first = note.preview.first || "Empty note";
  const second = note.preview.second;
  const isEmpty = !note.preview.first;
  // Stops a context-menu-dismissing click from also opening the note.
  const menuClosedAtRef = useRef(0);

  const rowActions: RowAction[] = [
    { key: "delete", label: "Delete", icon: Trash2, destructive: true, onSelect: onDelete },
  ];

  return (
    <RowActionsContextMenu
      items={rowActions}
      onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); }}
    >
    <div
      role="button"
      tabIndex={0}
      onClick={() => { if (Date.now() - menuClosedAtRef.current < 200) return; onOpen(); }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      className={cn(
        "group flex items-start gap-2 px-4 cursor-pointer transition-colors hover:bg-muted/40",
        compact ? "py-2.5 border-b border-border" : "py-3 border-b border-border/60",
      )}
    >
      <div className="flex-1 min-w-0">
        <p
          className={cn(
            compact ? "text-xs truncate leading-tight" : "text-sm truncate",
            isEmpty ? "italic text-muted-foreground" : compact ? "text-foreground font-medium" : "text-foreground",
          )}
        >
          {first}
        </p>
        {/* Compact rows always render the second line so every row keeps the
            same two-line height; drawer rows collapse it when empty. */}
        {compact ? (
          <p className="text-[11px] truncate leading-tight mt-0.5 text-muted-foreground">{second ?? ""}</p>
        ) : (
          second && <p className="text-xs text-muted-foreground truncate mt-0.5">{second}</p>
        )}
      </div>
      <div className={cn("flex items-center gap-1 shrink-0", compact && "mt-0.5")}>
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {relTime(note.modifiedAt)}
        </span>
        {onTogglePin && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onTogglePin();
            }}
            className={cn(
              "rounded hover:bg-accent transition-opacity",
              compact ? "p-0.5" : "p-1",
              pinned
                ? "text-primary opacity-100"
                : "text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
            )}
            title={pinned ? "Unpin from desktop" : "Pin to desktop"}
          >
            <Pin className={cn(compact ? "w-3 h-3" : "w-3.5 h-3.5", pinned && "fill-current")} />
          </button>
        )}
        <RowActionsDropdown
          items={rowActions}
          align="end"
          ariaLabel="Note actions"
          trigger={
            <button
              onClick={(e) => e.stopPropagation()}
              className={cn(
                "rounded hover:bg-accent opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity",
                compact ? "p-0.5" : "p-1",
              )}
              title="More"
            >
              <MoreHorizontal className={cn("text-muted-foreground", compact ? "w-3 h-3" : "w-3.5 h-3.5")} />
            </button>
          }
        />
      </div>
    </div>
    </RowActionsContextMenu>
  );
}

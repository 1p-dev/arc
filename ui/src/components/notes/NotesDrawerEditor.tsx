import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, MoreHorizontal, Pin, Trash2 } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { QuietScroller } from "@/components/QuietScroller";
import { useNotes, type NoteEntry } from "@/contexts/useNotes";
import { cn } from "@/lib/utils";
import "./note-editor.css";

/**
 * The mobile notes drawer's editor. It carries the rich editor, so it loads as
 * its own chunk through `editor-chunks.ts` rather than with the drawer.
 */

function relSavedTime(ts: number): string {
  const ms = Date.now() - ts;
  if (ms < 2_000) return "Saved";
  if (ms < 60_000) return `Saved ${Math.floor(ms / 1000)}s ago`;
  return `Saved ${Math.floor(ms / 60_000)}m ago`;
}

export interface NotesDrawerEditorProps {
  note: NoteEntry;
  onBack: () => void;
  onDelete: () => void;
  onTogglePin?: () => void;
  pinned: boolean;
}

export function NotesDrawerEditor({ note, onBack, onDelete, onTogglePin, pinned }: NotesDrawerEditorProps) {
  const { saveNote, deleteIfEmpty } = useNotes();
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [savedTick, setSavedTick] = useState(0); // forces re-render of "Saved Xs ago"
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<string | null>(null);
  const noteIdRef = useRef(note.id);
  noteIdRef.current = note.id;
  const contentRef = useRef(note.content);
  useEffect(() => { contentRef.current = note.content; }, [note.content]);

  // Tick the saved indicator label every 10s while the editor is open.
  useEffect(() => {
    if (savedAt === null) return;
    const handle = setInterval(() => setSavedTick((t) => t + 1), 10_000);
    return () => clearInterval(handle);
  }, [savedAt]);

  // On unmount: flush any pending save, AND drop the note silently if it
  // turned out empty (covers "+ New note" then immediate Back / drawer close).
  useEffect(() => {
    return () => {
      const id = noteIdRef.current;
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const pending = pendingRef.current;
      pendingRef.current = null;

      const finalContent = pending !== null ? pending : contentRef.current;

      if (finalContent.trim().length === 0) {
        void deleteIfEmpty(id, finalContent);
        return;
      }
      if (pending !== null) {
        void saveNote(id, pending);
      }
    };
  }, [saveNote, deleteIfEmpty]);

  const handleChange = useCallback(
    (md: string) => {
      pendingRef.current = md;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        const value = pendingRef.current ?? "";
        pendingRef.current = null;
        void saveNote(noteIdRef.current, value).then(() => setSavedAt(Date.now()));
      }, 500);
    },
    [saveNote],
  );

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      {/* Its right end is left to the sheet's cross (NotesDrawer). */}
      <div className="flex items-center gap-2 pl-3 pr-12 py-3 border-b border-border shrink-0">
        <button
          onClick={onBack}
          className="flex items-center justify-center w-7 h-7 rounded-xl hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
          title="Back"
        >
          <ArrowLeft className="w-4 h-4" />
        </button>
        <span
          className="text-[11px] text-muted-foreground"
          // Re-read savedTick so the relative label refreshes.
          data-tick={savedTick}
        >
          {savedAt !== null ? relSavedTime(savedAt) : ""}
        </span>
        <div className="flex-1" />
        {onTogglePin && (
          <button
            onClick={onTogglePin}
            className={cn(
              "p-1.5 rounded hover:bg-accent transition-colors",
              pinned ? "text-primary" : "text-muted-foreground hover:text-foreground",
            )}
            title={pinned ? "Unpin from desktop" : "Pin to desktop"}
          >
            <Pin className={cn("w-4 h-4", pinned && "fill-current")} />
          </button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              className="-my-2 grid h-11 w-11 place-items-center rounded hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
              title="More"
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onClick={onDelete}
              className="text-destructive focus:text-destructive"
            >
              <Trash2 className="w-3.5 h-3.5 mr-2" />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <QuietScroller frameClassName="flex-1" className="overflow-y-auto px-4 py-3">
        <MarkdownEditor
          value={note.content}
          readOnly={false}
          onChange={handleChange}
          placeholder="Type your note..."
          className="note-editor prose prose-sm dark:prose-invert max-w-none focus:outline-none min-h-full text-sm"
        />
      </QuietScroller>
    </div>
  );
}

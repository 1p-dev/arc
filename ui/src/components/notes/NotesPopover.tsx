import {
  forwardRef,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Plus,
  Search,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { QuietScroller } from "@/components/QuietScroller";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  useNotes,
  NOTES_STICKER_LIMIT,
  type NoteEntry,
} from "@/contexts/useNotes";
import { CORNER_POPUP_PLACEMENT } from "@/components/shell/corner-segments";
import { HEADER_POPOVER_MARKER } from "@/lib/header-popover";
import { LazyNotesPopoverEditor, preloadNotesPopoverEditor } from "./editor-chunks";
import { NoteEditorPlaceholder } from "./NoteEditorPlaceholder";
import { NoteListRow } from "./NoteListRow";

interface NotesPopoverProps {
  /** The corner's Notes trigger; the panel opens below it at the corner's
   *  placement, its nub pointing at the trigger and all four corners rounded
   *  (CORNER_POPUP_PLACEMENT, B45; data-shell-corner) while the
   *  HEADER_POPOVER_MARKER backing stays. */
  trigger: ReactNode;
}

const UNDO_VISIBLE_MS = 5000;

export const NotesPopover = forwardRef<HTMLDivElement, NotesPopoverProps>(
  function NotesPopover({ trigger }, _ref) {
    const {
      notes,
      createNote,
      deleteNote,
      undoDelete,
      isPinned,
      pinSticker,
      unpinSticker,
    } = useNotes();
    const [open, setOpen] = useState(false);
    const [view, setView] = useState<"list" | "editor">("list");
    const [currentNoteId, setCurrentNoteId] = useState<string | null>(null);
    const [search, setSearch] = useState("");
    // Inline-undo banner state. Holds the most recently deleted note id while
    // the user can still undo. Auto-hides after UNDO_VISIBLE_MS.
    const [pendingUndo, setPendingUndo] = useState<string | null>(null);
    const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // Opening the list starts the editor's download, so choosing a note rarely
    // waits for it (editor-chunks.ts).
    useEffect(() => {
      if (open) preloadNotesPopoverEditor();
    }, [open]);

    useEffect(() => {
      if (!open) {
        setView("list");
        setCurrentNoteId(null);
        setSearch("");
        setPendingUndo(null);
        if (undoTimerRef.current) {
          clearTimeout(undoTimerRef.current);
          undoTimerRef.current = null;
        }
      }
    }, [open]);

    useEffect(() => () => {
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    }, []);

    const filtered = useMemo(() => {
      const q = search.trim().toLowerCase();
      if (!q) return notes;
      return notes.filter((n) => n.content.toLowerCase().includes(q));
    }, [notes, search]);

    const currentNote = useMemo(
      () => (currentNoteId ? notes.find((n) => n.id === currentNoteId) ?? null : null),
      [notes, currentNoteId],
    );

    const handleOpen = useCallback((id: string) => {
      setCurrentNoteId(id);
      setView("editor");
    }, []);

    const handleBack = useCallback(() => {
      setView("list");
      setCurrentNoteId(null);
    }, []);

    const handleNew = useCallback(async () => {
      const id = await createNote();
      if (!id) {
        toast.error("Failed to create note");
        return;
      }
      setCurrentNoteId(id);
      setView("editor");
    }, [createNote]);

    const handleTogglePin = useCallback(
      (id: string) => {
        if (isPinned(id)) {
          unpinSticker(id);
          return;
        }
        const ok = pinSticker(id);
        if (!ok) {
          toast.error(`Maximum ${NOTES_STICKER_LIMIT} stickers open. Close one first.`);
        }
      },
      [isPinned, pinSticker, unpinSticker],
    );

    const handleDelete = useCallback(
      (id: string) => {
        deleteNote(id);
        if (currentNoteId === id) handleBack();
        setPendingUndo(id);
        if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
        undoTimerRef.current = setTimeout(() => {
          undoTimerRef.current = null;
          setPendingUndo((cur) => (cur === id ? null : cur));
        }, UNDO_VISIBLE_MS);
      },
      [currentNoteId, deleteNote, handleBack],
    );

    const handleUndo = useCallback(() => {
      if (!pendingUndo) return;
      const ok = undoDelete(pendingUndo);
      if (undoTimerRef.current) {
        clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
      }
      setPendingUndo(null);
      if (!ok) toast.error("Note already removed");
    }, [pendingUndo, undoDelete]);

    const handleDismissUndo = useCallback(() => {
      if (undoTimerRef.current) {
        clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
      }
      setPendingUndo(null);
    }, []);

    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent
          {...CORNER_POPUP_PLACEMENT}
          {...HEADER_POPOVER_MARKER}
          data-shell-corner=""
          className="w-[24rem] p-0"
        >
          {view === "list" ? (
            <ListView
              notes={filtered}
              total={notes.length}
              search={search}
              onSearchChange={setSearch}
              onNew={handleNew}
              onOpen={handleOpen}
              isPinned={isPinned}
              onTogglePin={handleTogglePin}
              onDelete={handleDelete}
              undoNoteId={pendingUndo}
              onUndo={handleUndo}
              onDismissUndo={handleDismissUndo}
            />
          ) : currentNote ? (
            <Suspense
              fallback={
                <NoteEditorPlaceholder
                  toolbarClassName="h-9 border-b border-border bg-card shrink-0"
                  bodyClassName="h-[min(22rem,calc(100vh-14rem))]"
                />
              }
            >
              <LazyNotesPopoverEditor
                key={currentNote.id}
                note={currentNote}
                pinned={isPinned(currentNote.id)}
                onClose={handleBack}
                onTogglePin={() => handleTogglePin(currentNote.id)}
                onDelete={() => handleDelete(currentNote.id)}
              />
            </Suspense>
          ) : (
            <UnavailableView onBack={handleBack} />
          )}
        </PopoverContent>
      </Popover>
    );
  },
);

// ---------- List view -------------------------------------------------------

interface ListViewProps {
  notes: NoteEntry[];
  total: number;
  search: string;
  onSearchChange: (q: string) => void;
  onNew: () => void;
  onOpen: (id: string) => void;
  isPinned: (id: string) => boolean;
  onTogglePin: (id: string) => void;
  onDelete: (id: string) => void;
  undoNoteId: string | null;
  onUndo: () => void;
  onDismissUndo: () => void;
}

function ListView({
  notes,
  total,
  search,
  onSearchChange,
  onNew,
  onOpen,
  isPinned,
  onTogglePin,
  onDelete,
  undoNoteId,
  onUndo,
  onDismissUndo,
}: ListViewProps) {
  return (
    <>
      <div className="flex items-center justify-between px-4 py-3 border-b border-border">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-semibold text-foreground">Notes</span>
          <Tooltip delayDuration={150}>
            <TooltipTrigger asChild>
              <span className="inline-flex items-center text-muted-foreground cursor-help">
                <Users className="w-3.5 h-3.5" />
              </span>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="max-w-[15rem] text-xs">
              Shared with all users on this runtime
            </TooltipContent>
          </Tooltip>
          <span className="text-xs text-muted-foreground">{total}</span>
        </div>
      </div>

      <div className="px-3 py-2 border-b border-border">
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
          <input
            type="search"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Search notes..."
            className="w-full h-8 rounded-xl pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground bg-muted outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
      </div>

      <QuietScroller frameClassName="h-[min(22rem,calc(100vh-14rem))]" className="overflow-y-auto">
        {notes.length === 0 ? (
          <p className="text-xs text-muted-foreground text-center py-8">
            {search.trim() ? "No matching notes" : "No notes yet"}
          </p>
        ) : (
          notes.map((n) => (
            <NoteListRow
              key={n.id}
              note={n}
              compact
              pinned={isPinned(n.id)}
              onOpen={() => onOpen(n.id)}
              onTogglePin={() => onTogglePin(n.id)}
              onDelete={() => onDelete(n.id)}
            />
          ))
        )}
      </QuietScroller>

      {undoNoteId && (
        <div className="border-t border-border px-3 py-2 flex items-center gap-2 bg-muted/40">
          <span className="text-xs text-foreground flex-1">Note deleted</span>
          <button
            onClick={onUndo}
            className="text-xs font-medium text-primary hover:underline"
          >
            Undo
          </button>
          <button
            onClick={onDismissUndo}
            className="p-0.5 rounded hover:bg-accent"
            title="Dismiss"
          >
            <X className="w-3 h-3 text-muted-foreground" />
          </button>
        </div>
      )}
      <div className="border-t border-border p-2">
        <button
          onClick={onNew}
          className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-border bg-card px-3 py-2 text-xs text-foreground hover:bg-accent transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          New note
        </button>
      </div>
    </>
  );
}

function UnavailableView({ onBack }: { onBack: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center p-6 text-center gap-3">
      <p className="text-sm text-muted-foreground">This note is no longer available.</p>
      <button
        onClick={onBack}
        className="text-xs text-foreground underline-offset-2 hover:underline"
      >
        Back to notes
      </button>
    </div>
  );
}

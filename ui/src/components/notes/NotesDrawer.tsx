import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowLeft,
  MoreHorizontal,
  Pin,
  Plus,
  Search,
  Trash2,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { useNotes, NOTES_STICKER_LIMIT, type NoteEntry } from "@/contexts/useNotes";
import { cn } from "@/lib/utils";
import { useStickerCapable } from "./useStickerCapable";

interface NotesDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function relTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h`;
  if (ms < 604_800_000) return `${Math.floor(ms / 86_400_000)}d`;
  const date = new Date(iso);
  return date.toLocaleDateString();
}

function relSavedTime(ts: number): string {
  const ms = Date.now() - ts;
  if (ms < 2_000) return "Saved";
  if (ms < 60_000) return `Saved ${Math.floor(ms / 1000)}s ago`;
  return `Saved ${Math.floor(ms / 60_000)}m ago`;
}

export function NotesDrawer({ open, onOpenChange }: NotesDrawerProps) {
  const { notes, createNote, deleteNote, undoDelete, isPinned, pinSticker, unpinSticker } = useNotes();
  const stickerCapable = useStickerCapable();
  const [view, setView] = useState<"list" | "editor">("list");
  const [currentNoteId, setCurrentNoteId] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  // Reset to list view whenever the drawer is closed -- avoids reopening
  // straight into a stale editor for a note that may have been deleted.
  useEffect(() => {
    if (!open) {
      setView("list");
      setCurrentNoteId(null);
      setSearch("");
    }
  }, [open]);

  const handleNew = useCallback(async () => {
    const id = await createNote();
    if (!id) {
      toast.error("Failed to create note");
      return;
    }
    setCurrentNoteId(id);
    setView("editor");
  }, [createNote]);

  const handleOpen = useCallback((id: string) => {
    setCurrentNoteId(id);
    setView("editor");
  }, []);

  const handleBack = useCallback(() => {
    setView("list");
    setCurrentNoteId(null);
  }, []);

  const handleDelete = useCallback(
    (id: string) => {
      deleteNote(id);
      if (currentNoteId === id) handleBack();
      toast("Note deleted", {
        action: {
          label: "Undo",
          onClick: () => {
            const ok = undoDelete(id);
            if (!ok) toast.error("Note already removed");
          },
        },
        duration: 5000,
      });
    },
    [currentNoteId, deleteNote, handleBack, undoDelete],
  );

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

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return notes;
    return notes.filter((n) => n.content.toLowerCase().includes(q));
  }, [notes, search]);

  const currentNote = useMemo(
    () => (currentNoteId ? notes.find((n) => n.id === currentNoteId) ?? null : null),
    [notes, currentNoteId],
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="p-0 w-full sm:max-w-md flex flex-col gap-0"
      >
        <TooltipProvider>
          {view === "list" ? (
            <NotesListView
              notes={filtered}
              search={search}
              onSearchChange={setSearch}
              onNew={handleNew}
              onOpen={handleOpen}
              onDelete={handleDelete}
              onTogglePin={stickerCapable ? handleTogglePin : undefined}
              isPinned={isPinned}
            />
          ) : currentNote ? (
            <NoteEditorView
              key={currentNote.id}
              note={currentNote}
              onBack={handleBack}
              onDelete={() => handleDelete(currentNote.id)}
              onTogglePin={stickerCapable ? () => handleTogglePin(currentNote.id) : undefined}
              pinned={isPinned(currentNote.id)}
            />
          ) : (
            <UnavailableNoteView onBack={handleBack} />
          )}
        </TooltipProvider>
      </SheetContent>
    </Sheet>
  );
}

// ---------- List view -------------------------------------------------------

interface NotesListViewProps {
  notes: NoteEntry[];
  search: string;
  onSearchChange: (q: string) => void;
  onNew: () => void;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
  onTogglePin?: (id: string) => void;
  isPinned: (id: string) => boolean;
}

function NotesListView({
  notes,
  search,
  onSearchChange,
  onNew,
  onOpen,
  onDelete,
  onTogglePin,
  isPinned,
}: NotesListViewProps) {
  return (
    <>
      <div className="px-4 pt-5 pb-3 border-b border-border shrink-0">
        <div className="flex items-center gap-2 mb-3">
          <h2 className="text-sm font-semibold text-foreground">Notes</h2>
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex items-center text-muted-foreground cursor-help">
                <Users className="w-3.5 h-3.5" />
              </span>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="max-w-[15rem] text-xs">
              Shared with all users on this gateway
            </TooltipContent>
          </Tooltip>
          <div className="flex-1" />
        </div>
        <div className="relative mb-2">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
          <input
            type="search"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Search notes..."
            className="w-full h-8 rounded-xl pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground bg-muted outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
        <button
          onClick={onNew}
          className="w-full inline-flex items-center justify-center gap-1.5 h-8 rounded-xl border border-border bg-card text-xs text-foreground hover:bg-accent transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          New note
        </button>
      </div>

      <div className="flex-1 overflow-y-auto scrollbar-thin">
        {notes.length === 0 ? (
          <div className="px-4 py-10 text-center text-xs text-muted-foreground">
            {search.trim() ? "No matching notes" : "No notes yet — tap New note to start"}
          </div>
        ) : (
          notes.map((n) => (
            <NotesListRow
              key={n.id}
              note={n}
              onOpen={() => onOpen(n.id)}
              onDelete={() => onDelete(n.id)}
              onTogglePin={onTogglePin ? () => onTogglePin(n.id) : undefined}
              pinned={isPinned(n.id)}
            />
          ))
        )}
      </div>
    </>
  );
}

interface NotesListRowProps {
  note: NoteEntry;
  onOpen: () => void;
  onDelete: () => void;
  onTogglePin?: () => void;
  pinned: boolean;
}

function NotesListRow({ note, onOpen, onDelete, onTogglePin, pinned }: NotesListRowProps) {
  const first = note.preview.first || "Empty note";
  const second = note.preview.second;
  const isEmpty = !note.preview.first;
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      className="group flex items-start gap-2 px-4 py-3 border-b border-border/60 cursor-pointer hover:bg-muted/40 transition-colors"
    >
      <div className="flex-1 min-w-0">
        <p
          className={cn(
            "text-sm truncate",
            isEmpty ? "italic text-muted-foreground" : "text-foreground",
          )}
        >
          {first}
        </p>
        {second && (
          <p className="text-xs text-muted-foreground truncate mt-0.5">{second}</p>
        )}
      </div>
      <div className="flex items-center gap-1 shrink-0">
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
              "p-1 rounded hover:bg-accent transition-opacity",
              pinned
                ? "text-primary opacity-100"
                : "text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
            )}
            title={pinned ? "Unpin from desktop" : "Pin to desktop"}
          >
            <Pin className={cn("w-3.5 h-3.5", pinned && "fill-current")} />
          </button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              onClick={(e) => e.stopPropagation()}
              className="p-1 rounded hover:bg-accent opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
              title="More"
            >
              <MoreHorizontal className="w-3.5 h-3.5 text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onClick={(e) => {
                e.stopPropagation();
                onDelete();
              }}
              className="text-destructive focus:text-destructive"
            >
              <Trash2 className="w-3.5 h-3.5 mr-2" />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

// ---------- Editor view -----------------------------------------------------

interface NoteEditorViewProps {
  note: NoteEntry;
  onBack: () => void;
  onDelete: () => void;
  onTogglePin?: () => void;
  pinned: boolean;
}

function NoteEditorView({ note, onBack, onDelete, onTogglePin, pinned }: NoteEditorViewProps) {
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
    <div className="flex flex-col h-full">
      <div className="flex items-center gap-2 px-3 py-3 border-b border-border shrink-0">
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
              className="p-1.5 rounded hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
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
      <div className="flex-1 overflow-y-auto px-4 py-3 scrollbar-thin">
        <MarkdownEditor
          value={note.content}
          readOnly={false}
          onChange={handleChange}
          placeholder="Type your note..."
          className="prose prose-sm dark:prose-invert max-w-none focus:outline-none min-h-full text-sm"
        />
      </div>
    </div>
  );
}

function UnavailableNoteView({ onBack }: { onBack: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center h-full p-6 text-center gap-3">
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

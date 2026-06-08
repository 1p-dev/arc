import {
  forwardRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  MoreHorizontal,
  Pin,
  Plus,
  Search,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  MarkdownEditorContent,
  MarkdownEditorRoot,
} from "@/components/MarkdownEditor";
import { isEffectivelyEmpty } from "@/lib/notes-api";
import { EditorBody } from "./EditorBody";
import { NotesToolbar } from "./NotesToolbar";
import {
  useNotes,
  NOTES_STICKER_LIMIT,
  type NoteEntry,
} from "@/contexts/useNotes";
import { cn } from "@/lib/utils";

interface NotesPopoverProps {
  trigger: ReactNode;
}

const UNDO_VISIBLE_MS = 5000;

function relTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  if (ms < 604_800_000) return `${Math.floor(ms / 86_400_000)}d ago`;
  return new Date(iso).toLocaleDateString();
}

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
        <PopoverContent align="end" sideOffset={12} className="w-[24rem] p-0 rounded-t-none">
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
            <EditorView
              key={currentNote.id}
              note={currentNote}
              pinned={isPinned(currentNote.id)}
              onClose={handleBack}
              onTogglePin={() => handleTogglePin(currentNote.id)}
              onDelete={() => handleDelete(currentNote.id)}
            />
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
              Shared with all users on this gateway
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

      <div className="h-[min(22rem,calc(100vh-14rem))] overflow-y-auto scrollbar-thin">
        {notes.length === 0 ? (
          <p className="text-xs text-muted-foreground text-center py-8">
            {search.trim() ? "No matching notes" : "No notes yet"}
          </p>
        ) : (
          notes.map((n) => (
            <Row
              key={n.id}
              note={n}
              pinned={isPinned(n.id)}
              onClick={() => onOpen(n.id)}
              onTogglePin={() => onTogglePin(n.id)}
              onDelete={() => onDelete(n.id)}
            />
          ))
        )}
      </div>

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

interface RowProps {
  note: NoteEntry;
  pinned: boolean;
  onClick: () => void;
  onTogglePin: () => void;
  onDelete: () => void;
}

function Row({ note, pinned, onClick, onTogglePin, onDelete }: RowProps) {
  const first = note.preview.first || "Empty note";
  const second = note.preview.second;
  const isEmpty = !note.preview.first;
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
      className={cn(
        "group flex items-start gap-2 px-4 py-2.5 border-b border-border cursor-pointer transition-colors",
        "hover:bg-muted/40",
      )}
    >
      <div className="flex-1 min-w-0">
        <p
          className={cn(
            "text-xs truncate leading-tight",
            isEmpty ? "italic text-muted-foreground" : "text-foreground font-medium",
          )}
        >
          {first}
        </p>
        <p className="text-[11px] truncate leading-tight mt-0.5 text-muted-foreground">
          {second || (isEmpty ? "" : "")}
        </p>
      </div>
      <div className="flex items-center gap-1 shrink-0 mt-0.5">
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {relTime(note.modifiedAt)}
        </span>
        <button
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin();
          }}
          className={cn(
            "p-0.5 rounded hover:bg-accent transition-opacity",
            pinned
              ? "text-primary opacity-100"
              : "text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
          )}
          title={pinned ? "Unpin from desktop" : "Pin to desktop"}
        >
          <Pin className={cn("w-3 h-3", pinned && "fill-current")} />
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              onClick={(e) => e.stopPropagation()}
              className="p-0.5 rounded hover:bg-accent opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
              title="More"
            >
              <MoreHorizontal className="w-3 h-3 text-muted-foreground" />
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

interface EditorViewProps {
  note: NoteEntry;
  pinned: boolean;
  onClose: () => void;
  onTogglePin: () => void;
  onDelete: () => void;
}

function EditorView({ note, pinned, onClose, onTogglePin, onDelete }: EditorViewProps) {
  const { saveNote, deleteIfEmpty } = useNotes();
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<string | null>(null);
  const noteIdRef = useRef(note.id);
  noteIdRef.current = note.id;
  const contentRef = useRef(note.content);
  useEffect(() => { contentRef.current = note.content; }, [note.content]);

  const saveNoteRef = useRef(saveNote);
  saveNoteRef.current = saveNote;
  const deleteIfEmptyRef = useRef(deleteIfEmpty);
  deleteIfEmptyRef.current = deleteIfEmpty;

  // On unmount: flush any pending edit, AND silently drop the note if empty.
  // Refs are used so this fires only on real unmount, never on re-renders.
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

      if (isEffectivelyEmpty(finalContent)) {
        void deleteIfEmptyRef.current(id, finalContent);
        return;
      }
      if (pending !== null) {
        void saveNoteRef.current(id, pending);
      }
    };
  }, []);

  const handleChange = useCallback(
    (md: string) => {
      pendingRef.current = md;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        const value = pendingRef.current ?? "";
        pendingRef.current = null;
        void saveNote(noteIdRef.current, value);
      }, 500);
    },
    [saveNote],
  );

  return (
    <MarkdownEditorRoot
      value={note.content}
      readOnly={false}
      onChange={handleChange}
    >
      {/* Floating toolbar -- replaces the chunky window-style header.
          Markdown buttons on the left scroll horizontally if they overflow;
          fixed sticker / delete / close cluster on the right. */}
      <div className="flex items-center gap-1 px-2 py-1.5 border-b border-border bg-card shadow-sm shrink-0">
        <div className="flex-1 min-w-0 overflow-x-auto scrollbar-none">
          <NotesToolbar />
        </div>
        <button
          onClick={onTogglePin}
          className={cn(
            "shrink-0 p-1 rounded hover:bg-accent transition-colors",
            pinned ? "text-primary" : "text-muted-foreground hover:text-foreground",
          )}
          title={pinned ? "Unpin from desktop" : "Pin to desktop"}
        >
          <Pin className={cn("w-3.5 h-3.5", pinned && "fill-current")} />
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              className="shrink-0 p-1 rounded hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
              title="More"
            >
              <MoreHorizontal className="w-3.5 h-3.5" />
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
        <button
          onClick={onClose}
          className="shrink-0 p-1 rounded hover:bg-accent transition-colors text-muted-foreground hover:text-foreground"
          title="Close (back to list)"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
      <EditorBody className="h-[min(22rem,calc(100vh-14rem))] flex-none">
        <MarkdownEditorContent
          placeholder="Type your note..."
          className="prose prose-sm dark:prose-invert max-w-none focus:outline-none min-h-full px-3 py-2 text-sm"
        />
      </EditorBody>
    </MarkdownEditorRoot>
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

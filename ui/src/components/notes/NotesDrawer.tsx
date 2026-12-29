import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  Plus,
  Search,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { QuietScroller } from "@/components/QuietScroller";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useNotes, NOTES_STICKER_LIMIT, type NoteEntry } from "@/contexts/useNotes";
import { LazyNotesDrawerEditor, preloadNotesDrawerEditor } from "./editor-chunks";
import { NoteEditorPlaceholder } from "./NoteEditorPlaceholder";
import { NoteListRow } from "./NoteListRow";
import { useStickerCapable } from "./useStickerCapable";

interface NotesDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function NotesDrawer({ open, onOpenChange }: NotesDrawerProps) {
  const { notes, createNote, deleteNote, undoDelete, isPinned, pinSticker, unpinSticker } = useNotes();
  const stickerCapable = useStickerCapable();
  const [view, setView] = useState<"list" | "editor">("list");
  const [currentNoteId, setCurrentNoteId] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  // Opening the list starts the editor's download, so choosing a note rarely
  // waits for it (editor-chunks.ts).
  useEffect(() => {
    if (open) preloadNotesDrawerEditor();
  }, [open]);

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
        // The sheet's own cross, 44px for a finger: it takes the corner that NotesDrawerEditor's header leaves free.
        className="p-0 w-full sm:max-w-md flex flex-col gap-0 [&>button]:right-1 [&>button]:top-1 [&>button]:flex [&>button]:h-11 [&>button]:w-11 [&>button]:items-center [&>button]:justify-center"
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
            <Suspense
              fallback={
                <NoteEditorPlaceholder
                  className="h-full"
                  toolbarClassName="h-[53px] border-b border-border shrink-0"
                  bodyClassName="flex-1"
                />
              }
            >
              <LazyNotesDrawerEditor
                key={currentNote.id}
                note={currentNote}
                onBack={handleBack}
                onDelete={() => handleDelete(currentNote.id)}
                onTogglePin={stickerCapable ? () => handleTogglePin(currentNote.id) : undefined}
                pinned={isPinned(currentNote.id)}
              />
            </Suspense>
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
              Shared with all users on this runtime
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

      <QuietScroller frameClassName="flex-1" className="overflow-y-auto">
        {notes.length === 0 ? (
          <div className="px-4 py-10 text-center text-xs text-muted-foreground">
            {search.trim() ? "No matching notes" : "No notes yet — tap New note to start"}
          </div>
        ) : (
          notes.map((n) => (
            <NoteListRow
              key={n.id}
              note={n}
              onOpen={() => onOpen(n.id)}
              onDelete={() => onDelete(n.id)}
              onTogglePin={onTogglePin ? () => onTogglePin(n.id) : undefined}
              pinned={isPinned(n.id)}
            />
          ))
        )}
      </QuietScroller>
    </>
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

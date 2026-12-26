import { useCallback, useEffect, useRef } from "react";
import { MoreHorizontal, Pin, Trash2, X } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  MarkdownEditorContent,
  MarkdownEditorRoot,
} from "@/components/MarkdownEditor";
import { isEffectivelyEmpty } from "@/lib/notes-api";
import { useNotes, type NoteEntry } from "@/contexts/useNotes";
import { cn } from "@/lib/utils";
import { EditorBody } from "./EditorBody";
import { NotesToolbar } from "./NotesToolbar";
import "./note-editor.css";

/**
 * The header popover's note editor. It carries the rich editor, so it loads as
 * its own chunk through `editor-chunks.ts` rather than with the popover.
 */
export interface NotesPopoverEditorProps {
  note: NoteEntry;
  pinned: boolean;
  onClose: () => void;
  onTogglePin: () => void;
  onDelete: () => void;
}

export function NotesPopoverEditor({ note, pinned, onClose, onTogglePin, onDelete }: NotesPopoverEditorProps) {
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
          className="note-editor prose prose-sm dark:prose-invert max-w-none focus:outline-none min-h-full px-3 py-2 text-sm"
        />
      </EditorBody>
    </MarkdownEditorRoot>
  );
}

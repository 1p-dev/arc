import { createContext, useContext } from "react";

// -- Types -------------------------------------------------------------------

export type StickerEntry = {
  noteId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
};

export type StickerLayout = {
  x: number;
  y: number;
  w: number;
  h: number;
};

export type NoteEntry = {
  id: string;
  modifiedAt: string;
  size: number;
  content: string;
  preview: { first: string; second: string };
};

export interface NotesContextValue {
  ready: boolean;
  workspaceId: string | null;
  loading: boolean;
  error: string | null;
  notes: NoteEntry[];
  refresh: () => Promise<void>;

  getContent: (id: string) => Promise<string>;
  createNote: () => Promise<string | null>;
  saveNote: (id: string, markdown: string) => Promise<void>;
  deleteNote: (id: string) => void;
  undoDelete: (id: string) => boolean;
  /** Silent: drops the note + server file when content is empty. No undo.
   *  Pass `expectedContent` when the caller has just-typed content that isn't
   *  yet reflected in the cached note (avoids races on tear-down). */
  deleteIfEmpty: (id: string, expectedContent?: string) => Promise<boolean>;

  openStickers: StickerEntry[];
  isPinned: (id: string) => boolean;
  pinSticker: (id: string) => boolean;
  unpinSticker: (id: string) => void;
  moveSticker: (id: string, x: number, y: number) => void;
  resizeSticker: (id: string, w: number, h: number) => void;
  bringStickerToFront: (id: string) => void;
}

// -- Constants ---------------------------------------------------------------

export const NOTES_STICKER_LIMIT = 5;

// -- Context (split into its own non-component file so React Fast Refresh
//    keeps working when the Provider is edited) ----------------------------

export const NotesContext = createContext<NotesContextValue | null>(null);

// -- Hook --------------------------------------------------------------------

export function useNotes(): NotesContextValue {
  const ctx = useContext(NotesContext);
  if (!ctx) {
    throw new Error("useNotes must be used within NotesProvider");
  }
  return ctx;
}

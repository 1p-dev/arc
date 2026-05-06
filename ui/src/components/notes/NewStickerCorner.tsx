import { useCallback } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import {
  useNotes,
  NOTES_STICKER_LIMIT,
} from "@/contexts/NotesContext";
import { useStickerCapable } from "./useStickerCapable";
import { cn } from "@/lib/utils";

export function NewStickerCorner() {
  const { ready, createNote, pinSticker, openStickers } = useNotes();
  const stickerCapable = useStickerCapable();

  const handleClick = useCallback(async () => {
    if (openStickers.length >= NOTES_STICKER_LIMIT) {
      toast.error(`Maximum ${NOTES_STICKER_LIMIT} stickers open. Close one first.`);
      return;
    }
    const id = await createNote();
    if (!id) {
      toast.error("Failed to create note");
      return;
    }
    pinSticker(id);
  }, [createNote, openStickers.length, pinSticker]);

  if (!stickerCapable) return null;
  if (!ready) return null;

  const atLimit = openStickers.length >= NOTES_STICKER_LIMIT;

  return (
    <button
      onClick={handleClick}
      className={cn(
        "group fixed bottom-3 right-3 z-30",
        "h-10 w-10 hover:w-32",
        "flex items-center justify-start gap-1.5 px-3",
        "bg-yellow-200 hover:bg-yellow-300 text-yellow-900",
        "border border-yellow-400/70 rounded-md shadow-md",
        "rotate-[-3deg] hover:rotate-0",
        "transition-all duration-200 ease-out overflow-hidden",
        "text-xs font-medium whitespace-nowrap",
        atLimit && "opacity-60",
      )}
      title={atLimit ? `Sticker limit (${NOTES_STICKER_LIMIT}) reached` : "Add note"}
      aria-label="Add note"
    >
      <Plus className="w-4 h-4 shrink-0 -ml-1.5 group-hover:ml-0 transition-all" />
      <span className="opacity-0 group-hover:opacity-100 transition-opacity duration-150">
        Add note
      </span>
    </button>
  );
}

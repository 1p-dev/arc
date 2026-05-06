import { useCallback } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  useNotes,
  NOTES_STICKER_LIMIT,
} from "@/contexts/useNotes";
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
    <Tooltip delayDuration={100}>
      <TooltipTrigger asChild>
        <button
          onClick={handleClick}
          aria-label="Add a note"
          className={cn(
            // Anchored to the right edge ~30% from the bottom.
            "group fixed right-0 top-[70%] -translate-y-1/2 z-30",
            // Sticky-note proportion. Big enough to read as paper.
            "w-32 h-40",
            // Pivot on the right edge so the page swings out from a hinge
            // behind the screen — only one corner (the top-left of the
            // page after rotation) peeks into the viewport.
            "origin-right",
            "translate-x-[70%] hover:translate-x-[28%]",
            "rotate-[-22deg] hover:rotate-[-10deg]",
            "transition-all duration-200 ease-out",
            // Paper look: subtle gradient for slight curl, soft border on
            // the visible edges, drop shadow toward the screen centre.
            "bg-gradient-to-br from-yellow-100 to-yellow-300",
            "group-hover:from-yellow-200 group-hover:to-yellow-300",
            "border border-yellow-600/25 rounded-sm",
            "shadow-[-12px_6px_22px_-6px_rgba(0,0,0,0.25)]",
            "text-yellow-900",
            atLimit && "opacity-60",
          )}
        >
          {/* Plus sits near the visible corner — the top-left of the page
              after rotation about the right hinge. */}
          <Plus
            className={cn(
              "absolute w-5 h-5 top-3 left-3",
              "transition-transform duration-200",
              "group-hover:scale-110",
            )}
          />
        </button>
      </TooltipTrigger>
      <TooltipContent side="left" className="text-xs">
        {atLimit
          ? `Sticker limit (${NOTES_STICKER_LIMIT}) reached`
          : "Add a note"}
      </TooltipContent>
    </Tooltip>
  );
}

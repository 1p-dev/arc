import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { toast } from "sonner";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card";
import {
  useNotes,
  NOTES_STICKER_LIMIT,
} from "@/contexts/useNotes";
import { useStickerCapable } from "./useStickerCapable";
import { cn } from "@/lib/utils";

// Frank's 66e26002 — disable the corner sticker by default so it doesn't
// appear on every page. Re-enable per build by flipping this to true.
export const STICKER_CORNER_ENABLED = false;

type CornerSide = "left" | "right";
const SIDE_LS_KEY = "agency-agent:notes:corner-side";

function readSide(): CornerSide {
  if (typeof window === "undefined") return "right";
  try {
    const raw = window.localStorage.getItem(SIDE_LS_KEY);
    if (raw === "left" || raw === "right") return raw;
  } catch {
    /* ignore */
  }
  return "right";
}

function writeSide(side: CornerSide): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SIDE_LS_KEY, side);
  } catch {
    /* ignore */
  }
}

export function NewStickerCorner() {
  const { ready, createNote, pinSticker, openStickers } = useNotes();
  const stickerCapable = useStickerCapable();
  const [side, setSide] = useState<CornerSide>(() => readSide());

  useEffect(() => {
    writeSide(side);
  }, [side]);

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
  const isRight = side === "right";

  // Side-specific class strings written out in full so Tailwind's JIT picks
  // them up. Both sides share the same base proportions / colours.
  // The `data-[state=open]:...` variants keep the corner in its extended
  // pose while the HoverCard is open — without them, the cursor leaving
  // the trigger snaps it back to rest and the tooltip flies away before
  // the user can reach the toggle below it.
  const sideClasses = isRight
    ? "right-0 origin-right translate-x-[70%] hover:translate-x-[28%] data-[state=open]:translate-x-[28%] rotate-[-22deg] hover:rotate-[-10deg] data-[state=open]:rotate-[-10deg] bg-gradient-to-br shadow-[-12px_6px_22px_-6px_rgba(0,0,0,0.18)]"
    : "left-0 origin-left translate-x-[-70%] hover:translate-x-[-28%] data-[state=open]:translate-x-[-28%] rotate-[22deg] hover:rotate-[10deg] data-[state=open]:rotate-[10deg] bg-gradient-to-bl shadow-[12px_6px_22px_-6px_rgba(0,0,0,0.18)]";

  return (
    <HoverCard openDelay={120} closeDelay={300}>
      <HoverCardTrigger asChild>
        <button
          onClick={handleClick}
          aria-label="Add a note"
          className={cn(
            // Mounted inside <main>'s overflow-hidden box so the off-content
            // portion of the page is clipped (looks like the corner is
            // tucked behind the sidebar / past the viewport edge).
            "group absolute top-[70%] -translate-y-1/2 z-30",
            "w-32 h-40 rounded-lg border border-yellow-400/25",
            "from-yellow-50 to-yellow-200",
            "group-hover:from-yellow-100 group-hover:to-yellow-200",
            "transition-all duration-200 ease-out",
            sideClasses,
            atLimit && "opacity-60",
          )}
        />
      </HoverCardTrigger>
      {/* Wrapper is transparent / unstyled so the two inner pieces float
          as visually separate cards: the main "Add a note" tooltip card
          and a small toggle pill below it. */}
      <HoverCardContent
        side={isRight ? "left" : "right"}
        align="center"
        sideOffset={8}
        className="w-auto p-0 bg-transparent border-none shadow-none space-y-1.5"
      >
        <div className="bg-popover text-popover-foreground border border-border rounded-xl shadow-md px-3 py-1.5 text-sm font-medium">
          {atLimit
            ? `Sticker limit (${NOTES_STICKER_LIMIT}) reached`
            : "Add a note"}
        </div>
        <button
          type="button"
          onClick={() => setSide(isRight ? "left" : "right")}
          className="block mx-auto text-[11px] text-muted-foreground hover:text-foreground transition-colors flex items-center gap-1"
        >
          {isRight ? (
            <>
              <ArrowLeft className="w-3 h-3" />
              <span>Move to left</span>
            </>
          ) : (
            <>
              <span>Move to right</span>
              <ArrowRight className="w-3 h-3" />
            </>
          )}
        </button>
      </HoverCardContent>
    </HoverCard>
  );
}

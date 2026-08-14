import { useState } from "react";
import { NotebookPen } from "lucide-react";
import { useNotes } from "@/contexts/useNotes";
import { NotesDrawer } from "./NotesDrawer";
import { NotesPopover } from "./NotesPopover";
import { useStickerCapable } from "./useStickerCapable";
import { cn } from "@/lib/utils";

const buttonClass = (ready: boolean) =>
  cn(
    "group relative h-10 w-10 rounded-xl topbar-frost flex items-center justify-center transition-all",
    // When the popover is open the icon reads as "selected": white chip with a
    // black glyph, and a white caret beneath it pointing down to the panel that
    // squares up against the header's bottom edge.
    "data-[state=open]:bg-[hsl(var(--card-foreground))] data-[state=open]:text-[hsl(var(--card))] data-[state=open]:border-[hsl(var(--card-foreground))]",
    !ready && "opacity-50 cursor-not-allowed",
  );

// White downward caret shown beneath a header icon button while its dropdown is
// open. Sits in the gutter between the 40px icon and the header's bottom edge.
function SelectedCaret() {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute left-1/2 -ml-2 top-full -mt-px hidden h-0 w-0 border-x-[8px] border-x-transparent border-t-[13px] border-t-[hsl(var(--card-foreground))] origin-top animate-in fade-in-0 zoom-in-50 duration-200 group-data-[state=open]:block"
    />
  );
}

export function NotesButton() {
  const { ready } = useNotes();
  const stickerCapable = useStickerCapable();

  if (stickerCapable) {
    // Desktop: compact popover anchored to the button — same shape as the
    // operator alerts dropdown. Editing happens in floating stickers.
    return (
      <NotesPopover
        trigger={
          <button
            disabled={!ready}
            className={buttonClass(ready)}
            aria-label="Notes"
            title="Notes"
          >
            <NotebookPen className="w-5 h-5" />
            <SelectedCaret />
          </button>
        }
      />
    );
  }

  // Mobile / narrow: full drawer with inline editor (no stickers possible).
  return <NotesDrawerButton ready={ready} />;
}

function NotesDrawerButton({ ready }: { ready: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        onClick={() => setOpen(true)}
        disabled={!ready}
        className={buttonClass(ready)}
        aria-label="Notes"
        title="Notes"
      >
        <NotebookPen className="w-5 h-5" />
      </button>
      <NotesDrawer open={open} onOpenChange={setOpen} />
    </>
  );
}

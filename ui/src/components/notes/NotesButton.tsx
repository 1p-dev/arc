import { useState } from "react";
import { NotebookPen } from "lucide-react";
import { useNotes } from "@/contexts/useNotes";
import { NotesDrawer } from "./NotesDrawer";
import { NotesPopover } from "./NotesPopover";
import { useStickerCapable } from "./useStickerCapable";
import { cn } from "@/lib/utils";

const buttonClass = (ready: boolean) =>
  cn(
    "relative h-10 w-10 rounded-xl border flex items-center justify-center transition-all",
    "border-border bg-card text-muted-foreground hover:bg-accent",
    !ready && "opacity-50 cursor-not-allowed",
  );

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

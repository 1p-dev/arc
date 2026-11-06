import { useState } from "react";
import { NotebookPen } from "lucide-react";
import { useNotes } from "@/contexts/useNotes";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { NotesDrawer } from "./NotesDrawer";
import { NotesPopover } from "./NotesPopover";
import { useStickerCapable } from "./useStickerCapable";
import { cn } from "@/lib/utils";

/**
 * The Notes widget of the floating status corner: its h-8 round trigger
 * (private-repo/1p/plans/ui-shell/ rulings 4 and 22, B21) on the floating row's one surface
 * (.shell-float in index.css, B34: opaque bg-card on the raised tier with the
 * inset square backing), and the not-ready state dimmed through colour rather
 * than opacity.
 */
const buttonClass = (ready: boolean) =>
  cn(
    "shell-float group flex w-8 items-center justify-center text-foreground transition-all hover:bg-accent data-[state=open]:bg-accent",
    !ready && "cursor-not-allowed text-muted-foreground",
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
            <NotebookPen className="h-4 w-4" />
            <ShellTouchReach />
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
        <NotebookPen className="h-4 w-4" />
        <ShellTouchReach />
      </button>
      <NotesDrawer open={open} onOpenChange={setOpen} />
    </>
  );
}

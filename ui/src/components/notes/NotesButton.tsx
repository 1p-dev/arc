import { useState } from "react";
import { NotebookPen } from "lucide-react";
import { useNotes } from "@/contexts/NotesContext";
import { NotesDrawer } from "./NotesDrawer";
import { cn } from "@/lib/utils";

export function NotesButton() {
  const [open, setOpen] = useState(false);
  const { ready } = useNotes();

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        disabled={!ready}
        className={cn(
          "relative h-10 w-10 rounded-xl border flex items-center justify-center transition-all",
          "border-border bg-card text-muted-foreground hover:bg-accent",
          !ready && "opacity-50 cursor-not-allowed",
        )}
        aria-label="Notes"
        title="Notes"
      >
        <NotebookPen className="w-5 h-5" />
      </button>
      <NotesDrawer open={open} onOpenChange={setOpen} />
    </>
  );
}

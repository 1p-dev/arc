import { useState, type ReactNode } from "react";
import { Check, Loader2, Pencil, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useGateway } from "@/gateway/hooks";
import { setMemorySpaceTitle } from "@/gateway/memorySpaceTitle";
import { cn } from "@/lib/utils";

/**
 * Renames a memory space, of any kind, where its title is shown: the header of one of the instance's own Memory
 * Spaces and the card of a connected memory (Frank, 2026-11-20). The pencil opens the title for editing; Enter or the
 * check saves it through `memory_spaces.set_title`, the same method `memory_accounts` `update` with `title` calls.
 * Saving it empty goes back to the title it has without one, shown as the field's placeholder: its provider's, or
 * for one of the instance's own, its slug.
 */
export function SpaceTitleEditor({
  space,
  title,
  clearsTo,
  heading,
  inputClassName,
  onRenamed,
}: {
  /** What the runtime names the space by: its registry id, or the instance's own slug. */
  space: string;
  title: string;
  /** The title an empty save goes back to. */
  clearsTo: string;
  /** The title as this surface shows it. */
  heading: ReactNode;
  inputClassName?: string;
  onRenamed?: () => void;
}) {
  const gateway = useGateway();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const next = draft.trim();
    if (next === title) {
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      await setMemorySpaceTitle(gateway, space, next || null);
      toast.success(next ? "Renamed." : `Back to ${JSON.stringify(clearsTo)}.`);
      setEditing(false);
      onRenamed?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <span className="flex min-w-0 items-center gap-2">
        {heading}
        <button
          type="button"
          onClick={() => {
            setDraft(title);
            setEditing(true);
          }}
          className="shrink-0 text-muted-foreground transition-colors hover:text-foreground"
          title="Rename"
          aria-label="Rename"
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {/* The heading stays for assistive technology, and a dialog keeps its title, while the field is open. */}
      <span className="sr-only">{heading}</span>
      <Input
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") void save();
          if (event.key === "Escape") setEditing(false);
        }}
        placeholder={clearsTo}
        aria-label="Title"
        autoFocus
        disabled={saving}
        className={cn("h-8 w-56 max-w-full", inputClassName)}
      />
      <Button size="sm" variant="ghost" className="h-8 px-2" onClick={() => void save()} disabled={saving} title="Save title" aria-label="Save title">
        {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
      </Button>
      <Button size="sm" variant="ghost" className="h-8 px-2" onClick={() => setEditing(false)} disabled={saving} title="Cancel" aria-label="Cancel">
        <X className="h-4 w-4" />
      </Button>
    </span>
  );
}

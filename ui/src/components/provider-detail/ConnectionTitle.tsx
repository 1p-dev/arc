import { useEffect, useRef, useState } from "react";
import { Check, Loader2, Pencil, X } from "lucide-react";
import { DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PANEL_BAND_BUTTON } from "@/components/panels/panel-controls-slot";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { cn } from "@/lib/utils";

/** The runtime's limit on a connection name (`providers.setAccountName`). */
const NAME_MAX = 64;

/**
 * The modal's title: the connection's name, large, and renamed in place where
 * the page can rename it. A press anywhere on the name (a button laid over it,
 * with the pencil inside) opens a field holding the name; Enter saves, Escape
 * or the cross leaves it as it was. An empty name removes the operator's own
 * and the account goes back to its default name, which the field shows as its
 * placeholder.
 *
 * The heading stays a plain heading so the dialog keeps the name as its own
 * accessible name; the button over it is named for what it does. While the
 * field is open the dialog's Escape belongs to the field (the modal holds the
 * editing state for that reason), and when it closes the focus goes back to
 * the name's button.
 */
export function ConnectionTitle({
  name,
  customName,
  defaultName,
  onRename,
  editing,
  onEditingChange,
}: {
  /** What the title shows: the operator's name, else the default. */
  name: string;
  /** The operator's own name, which the field starts from; undefined when there is none. */
  customName?: string;
  /** The name the account goes back to without one, shown as the field's placeholder. */
  defaultName: string;
  /** Present where the connection can be renamed. Rejects to keep the field open (the page says why). */
  onRename?: (name: string) => Promise<void>;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
}) {
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);

  useEffect(() => {
    if (wasEditing.current && !editing) renameButton.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  const start = () => {
    setDraft(customName ?? "");
    onEditingChange(true);
  };

  const save = async () => {
    if (!onRename || saving) return;
    const next = draft.trim();
    if (next === (customName ?? "")) {
      onEditingChange(false);
      return;
    }
    setSaving(true);
    try {
      await onRename(next);
      onEditingChange(false);
    } catch {
      // The page reports the runtime's error and the field stays open.
    } finally {
      setSaving(false);
    }
  };

  if (editing && onRename) {
    return (
      <>
        <DialogTitle className="sr-only">{name}</DialogTitle>
        <form
          className="flex min-w-0 items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") onEditingChange(false);
            }}
            maxLength={NAME_MAX}
            autoFocus
            placeholder={defaultName}
            aria-label="Connection name"
            className="h-10 min-w-0 flex-1 px-2.5 text-xl font-semibold md:text-xl"
          />
          <button
            type="submit"
            disabled={saving}
            aria-label="Save connection name"
            title="Save"
            className={cn(PANEL_BAND_BUTTON, "relative text-foreground")}
          >
            {saving ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Check aria-hidden="true" className="h-4 w-4" />}
            <ShellTouchReach />
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => onEditingChange(false)}
            aria-label="Cancel renaming"
            title="Cancel"
            className={cn(PANEL_BAND_BUTTON, "relative")}
          >
            <X aria-hidden="true" className="h-4 w-4" />
            <ShellTouchReach />
          </button>
        </form>
      </>
    );
  }

  return (
    <div
      className={cn(
        "relative -mx-2 flex w-fit min-w-0 max-w-[calc(100%+1rem)] items-center gap-2 rounded-lg px-2",
        onRename && "group transition-colors hover:bg-accent",
      )}
    >
      <DialogTitle className="min-w-0 truncate text-xl font-semibold leading-10 tracking-normal">{name}</DialogTitle>
      {onRename ? (
        <>
          <Pencil
            aria-hidden="true"
            className="h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground"
          />
          <button
            ref={renameButton}
            type="button"
            onClick={start}
            aria-label="Rename connection"
            title="Rename"
            data-rename-connection
            className="absolute inset-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </>
      ) : null}
    </div>
  );
}

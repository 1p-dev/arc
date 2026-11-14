import { useEffect, useRef, useState } from "react";
import { Loader2, Pencil } from "lucide-react";
import { DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** The runtime's limit on a connection name (`providers.setAccountName`). */
const NAME_MAX = 64;

/** The field and its buttons reach 44px on a touch screen (ui-responsive). */
const TOUCH_HEIGHT = "[@media(pointer:coarse)]:h-11";

/**
 * The rename field: an input holding the operator's own name, with Cancel and
 * Save in words. Enter or Save saves, Escape or Cancel leaves the name as it
 * was. An empty name removes the operator's own and the account goes back to
 * its default name (its email, else its provider), which the field shows as
 * its placeholder. One editor for the account window's title and the Accounts
 * page's rows, so the two cannot drift: they save through the same call and
 * behave the same way.
 *
 * Escape: Radix's dialog listens for it on the document in the capture phase,
 * so a field inside a dialog cannot keep the dialog open by itself. The owner
 * of such a dialog holds the editing state and calls `preventDefault()` in
 * the dialog's `onEscapeKeyDown` (ProviderDetailModal does). A field on the
 * page needs nothing more: this one stops the key here.
 */
export function ConnectionNameField({
  customName,
  defaultName,
  onRename,
  onDone,
  inputClassName,
  className,
}: {
  /** The operator's own name, which the field starts from; undefined when there is none. */
  customName?: string;
  /** The name the account goes back to without one, shown as the field's placeholder. */
  defaultName: string;
  /** Rejects to keep the field open (the page says why). */
  onRename: (name: string) => Promise<void>;
  /** The field is finished, saved or not. */
  onDone: () => void;
  inputClassName?: string;
  className?: string;
}) {
  const [draft, setDraft] = useState(customName ?? "");
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (saving) return;
    const next = draft.trim();
    if (next === (customName ?? "")) {
      onDone();
      return;
    }
    setSaving(true);
    try {
      await onRename(next);
      onDone();
    } catch {
      // The page reports the runtime's error and the field stays open.
    } finally {
      setSaving(false);
    }
  };

  // On a narrow surface the buttons wrap under the field rather than squeeze it.
  return (
    <form
      className={cn("flex min-w-0 flex-wrap items-center gap-2", className)}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <Input
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onDone();
          }
        }}
        maxLength={NAME_MAX}
        autoFocus
        placeholder={defaultName}
        aria-label="Connection name"
        className={cn("min-w-[10rem] max-w-sm flex-1 px-2.5", TOUCH_HEIGHT, inputClassName)}
      />
      <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onDone} className={TOUCH_HEIGHT}>
        Cancel
      </Button>
      <Button type="submit" size="sm" disabled={saving} aria-label="Save connection name" className={cn("min-w-[4.5rem]", TOUCH_HEIGHT)}>
        {saving ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : "Save"}
      </Button>
    </form>
  );
}

/**
 * The modal's title: the connection's name, large, and renamed in place where
 * the page can rename it. A press anywhere on the name (a button laid over it,
 * with the pencil inside) opens a field holding the name; Enter or Save saves,
 * Escape or Cancel leaves it as it was. An empty name removes the operator's own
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
  const renameButton = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);

  useEffect(() => {
    if (wasEditing.current && !editing) renameButton.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  if (editing && onRename) {
    return (
      <>
        <DialogTitle className="sr-only">{name}</DialogTitle>
        <ConnectionNameField
          customName={customName}
          defaultName={defaultName}
          onRename={onRename}
          onDone={() => onEditingChange(false)}
          inputClassName="h-10 text-xl font-semibold md:text-xl"
        />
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
            onClick={() => onEditingChange(true)}
            aria-label="Rename connection"
            title="Rename"
            data-rename-connection
            className="absolute inset-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:-inset-y-0.5"
          />
        </>
      ) : null}
    </div>
  );
}

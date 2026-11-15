import { useEffect, useRef, useState } from "react";
import { Check, Loader2, Pencil, X } from "lucide-react";
import { DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/** The runtime's limit on a connection name (`providers.setAccountName`). */
const NAME_MAX = 64;

/**
 * The input: the name's own type in the name's own place, so editing reads as the title itself becoming editable and
 * nothing jumps. No box: a hairline under the text (the site's input hairline), the focus ring's colour on it while
 * the field has focus, sized to what is typed. The type is the caller's (`typeClassName`), the same classes as the
 * name it replaces.
 */
const INPUT_BASE =
  "min-w-[6ch] max-w-full rounded-none border-0 border-b border-border bg-transparent p-0 text-foreground " +
  "placeholder:text-muted-foreground/60 focus:outline-none focus-visible:border-ring";

/**
 * A small quiet round icon button at the row's control size: 32px, 44px on a touch screen. The negative margin keeps the
 * line as tall as the title it replaces (20px), so the row's other lines do not move when the field opens.
 */
const ICON_BUTTON =
  "-my-1.5 flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 [@media(pointer:coarse)]:my-0 [@media(pointer:coarse)]:size-11";

/** Quiet words for the account window, where a cross beside the dialog's own close would read as two closes. */
const WORD_BUTTON =
  "inline-flex h-7 shrink-0 items-center rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:px-3";

/**
 * The rename field: an input holding the operator's own name. Enter saves, Escape leaves the name as it was, and an
 * empty name removes the operator's own so the account goes back to its default name (its email, else its provider),
 * which the field shows as its placeholder. One editor for the account window's title and the Accounts page's rows,
 * so the two cannot drift: they save through the same call and behave the same way.
 *
 * Two variants. `row`: the row's title becoming editable, with two small quiet icon buttons (a check and a cross,
 * named "Save name" and "Cancel"), and leaving the field saves it. `title`: the window's title, with the words Save
 * and Cancel, small and quiet, and no save on leaving.
 *
 * Escape: Radix's dialog listens for it on the document in the capture phase, so a field inside a dialog cannot keep
 * the dialog open by itself. The owner of such a dialog holds the editing state and calls `preventDefault()` in the
 * dialog's `onEscapeKeyDown` (ProviderDetailModal does). A field on the page needs nothing more: this one stops the
 * key here.
 */
export function ConnectionNameField({
  customName,
  defaultName,
  onRename,
  onDone,
  variant,
  typeClassName,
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
  variant: "row" | "title";
  /** The name's own type (size, weight, line height), so the field sits where the name was. */
  typeClassName: string;
  className?: string;
}) {
  const [draft, setDraft] = useState(customName ?? "");
  const [saving, setSaving] = useState(false);
  // Set when the field is being left on purpose (Escape, Cancel), so the blur that follows saves nothing.
  const leaving = useRef(false);
  const form = useRef<HTMLFormElement>(null);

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
      leaving.current = true;
      onDone();
    } catch {
      // The page reports the runtime's error and the field stays open.
    } finally {
      setSaving(false);
    }
  };

  const cancel = () => {
    leaving.current = true;
    onDone();
  };

  const row = variant === "row";
  return (
    <form
      ref={form}
      className={cn("flex min-w-0 items-center gap-1.5", !row && "flex-wrap gap-2", className)}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <input
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            cancel();
          }
        }}
        onBlur={(event) => {
          // On the row, leaving the field saves it, unless it is only moving to this field's own buttons or being cancelled.
          if (!row || leaving.current || saving) return;
          if (form.current?.contains(event.relatedTarget as Node | null)) return;
          void save();
        }}
        maxLength={NAME_MAX}
        size={Math.min(Math.max(draft.length || defaultName.length, 8) + 1, 40)}
        autoFocus
        placeholder={defaultName}
        aria-label="Connection name"
        className={cn(
          INPUT_BASE,
          typeClassName,
          // A touch target is 44px tall; the hairline stays under the text instead of at the bottom of the box.
          "[@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:border-b-0 " +
            "[@media(pointer:coarse)]:[background:linear-gradient(hsl(var(--border)),hsl(var(--border)))_0_calc(50%+12px)/100%_1px_no-repeat] " +
            "[@media(pointer:coarse)]:focus-visible:[background-image:linear-gradient(hsl(var(--ring)),hsl(var(--ring)))]",
        )}
      />
      {row ? (
        <>
          <button type="submit" disabled={saving} aria-label="Save name" title="Save name" className={ICON_BUTTON}>
            {saving ? <Loader2 aria-hidden="true" className="size-3.5 animate-spin" /> : <Check aria-hidden="true" className="size-4" />}
          </button>
          <button type="button" disabled={saving} onClick={cancel} aria-label="Cancel" title="Cancel" className={ICON_BUTTON}>
            <X aria-hidden="true" className="size-4" />
          </button>
        </>
      ) : (
        <>
          <button type="button" disabled={saving} onClick={cancel} className={WORD_BUTTON}>
            Cancel
          </button>
          <button type="submit" disabled={saving} aria-label="Save connection name" className={cn(WORD_BUTTON, "text-foreground")}>
            {saving ? <Loader2 aria-hidden="true" className="size-3.5 animate-spin" /> : "Save"}
          </button>
        </>
      )}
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
          variant="title"
          typeClassName="h-10 text-xl font-semibold leading-10 tracking-normal"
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
            className="h-4 w-4 shrink-0 text-muted-foreground opacity-0 transition-[color,opacity] group-focus-within/header:opacity-100 group-hover/header:opacity-100 group-hover:text-foreground [@media(pointer:coarse)]:opacity-100"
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

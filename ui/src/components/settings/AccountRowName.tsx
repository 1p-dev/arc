import { useEffect, useRef } from "react";
import { Pencil } from "lucide-react";
import { ConnectionNameField } from "@/components/provider-detail/ConnectionTitle";

/**
 * An account row's title on the Accounts page, renamed where it stands. The
 * whole title line is the button (the name, the pencil and a little padding:
 * 32px tall, 44px on a touch screen, without making the row taller). The pencil
 * beside the name shows whenever the pointer is anywhere on the row or focus is
 * inside it (and always on a coarse pointer, where there is no hover); a press
 * on the line opens the same field the account window's title uses (`ConnectionNameField`), so
 * the row and the window save through one call and behave one way: Enter or
 * Save saves, Escape or Cancel leaves it, and an empty name goes back to the
 * email. A press here never opens the account: the row's own press is stopped.
 *
 * `name` is what the row shows (the operator's name, else the email, else the
 * provider: `accountDisplayName`); `defaultName` is what it shows without one,
 * the field's placeholder.
 */
export function AccountRowName({
  name,
  customName,
  defaultName,
  editing,
  onEditingChange,
  onRename,
}: {
  name: string;
  customName?: string;
  defaultName: string;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  /** Absent where the account cannot be renamed (an environment key): the name is plain text. */
  onRename?: (name: string) => Promise<void>;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !editing) button.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  if (!onRename) return <p className="truncate text-sm font-medium text-foreground">{name}</p>;

  if (editing) {
    return (
      <div data-account-name-field onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
        <ConnectionNameField
          customName={customName}
          defaultName={defaultName}
          onRename={onRename}
          onDone={() => onEditingChange(false)}
          variant="row"
          typeClassName="h-5 text-sm font-medium leading-5"
        />
      </div>
    );
  }

  return (
    <button
      ref={button}
      type="button"
      data-rename-account
      title="Rename"
      aria-label={`Rename ${name}`}
      onClick={(event) => {
        event.stopPropagation();
        onEditingChange(true);
      }}
      onKeyDown={(event) => event.stopPropagation()}
      className="-mx-1.5 -my-1.5 flex min-h-8 w-[calc(100%+0.75rem)] max-w-none items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-sm font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:my-0 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-0"
    >
      <span className="truncate">{name}</span>
      <Pencil
        aria-hidden="true"
        className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 [@media(pointer:coarse)]:opacity-100"
      />
    </button>
  );
}

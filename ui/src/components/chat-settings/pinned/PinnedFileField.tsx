import { useEffect, useId, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { FileText } from "lucide-react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { PinnedPlace } from "./pins-answer";
import { useWorkspaceFileSuggestions } from "./useWorkspaceFileSuggestions";

/**
 * A file's path in the chat's workspace: typed whole, or picked from the workspace's files whose names hold what is
 * typed (a combobox, ARIA's editable pattern with a list). The arrow keys move through the files and Enter takes one;
 * Enter with none chosen adds what is typed, so a path the search does not reach can still be given. Escape closes
 * the list and leaves the dialog open; with no list, Escape is the dialog's. The list sits
 * in the flow under the field, so nothing in the tab's scroller clips it. With no folder to search, it is a plain
 * path field.
 */
export function PinnedFileField({
  id,
  value,
  onChange,
  onSubmit,
  filesRoot,
  describedBy,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  /** Enter with no file chosen in the list. */
  onSubmit: () => void;
  filesRoot: PinnedPlace["filesRoot"];
  describedBy?: string;
}) {
  const listId = useId();
  const suggestions = useWorkspaceFileSuggestions(filesRoot, value);
  const [focused, setFocused] = useState(false);
  const [active, setActive] = useState(-1);
  // A file just taken closes the list until the person types again.
  const [taken, setTaken] = useState<string | null>(null);
  const shown = suggestions.filter((path) => path !== value);
  const open = focused && taken !== value && shown.length > 0;
  const activeIndex = open && active < shown.length ? active : -1;

  const take = (path: string) => {
    onChange(path);
    setTaken(path);
    setActive(-1);
  };

  // The dialog closes on Escape from a capture listener on the document (Radix's DismissableLayer), which runs before
  // the field's own handler. The window's capture runs before it, and the layer leaves a handled Escape alone
  // (`defaultPrevented`), so while the list is open Escape closes only the list.
  useEffect(() => {
    if (!open) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setTaken(value);
      setActive(-1);
    };
    window.addEventListener("keydown", onEscape, true);
    return () => window.removeEventListener("keydown", onEscape, true);
  }, [open, value]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    // A key that confirms an input method's composition is not the person's Enter.
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!open) return;
      event.preventDefault();
      const count = shown.length;
      const down = event.key === "ArrowDown";
      // Down from the field goes to the first file and past the last back to the first; up goes the other way round.
      setActive((current) => {
        const from = current >= 0 && current < count ? current : -1;
        if (down) return from + 1 >= count ? 0 : from + 1;
        return from <= 0 ? count - 1 : from - 1;
      });
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const chosen = activeIndex >= 0 ? shown[activeIndex] : undefined;
      if (chosen) take(chosen);
      else onSubmit();
    }
  };

  return (
    <div className="min-w-0 flex-1">
      <Input
        id={id}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
        aria-describedby={describedBy}
        autoComplete="off"
        spellCheck={false}
        value={value}
        placeholder={filesRoot ? "Search the workspace, or type a path" : "Path in the workspace, such as notes/brief.md"}
        onChange={(event) => {
          onChange(event.target.value);
          setTaken(null);
          setActive(-1);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={onKeyDown}
        className="h-[34px] rounded-[10px] px-3"
      />
      {open ? (
        <ul
          id={listId}
          role="listbox"
          aria-label="Files in the workspace"
          className="mt-1.5 rounded-xl bg-popover p-1.5 shadow-floating"
        >
          {shown.map((path, index) => (
            <li
              key={path}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              // The field keeps focus: a press on a file takes it without blurring the field first.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => take(path)}
              className={cn(
                "flex min-h-8 cursor-pointer items-center gap-2 rounded-[9px] px-2.5 py-1 text-sm text-foreground",
                index === activeIndex ? "bg-accent" : "hover:bg-accent/60",
              )}
            >
              <FileText aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 break-all">{path}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

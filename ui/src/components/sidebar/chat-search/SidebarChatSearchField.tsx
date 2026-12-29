import { Search } from "lucide-react";
import { useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { cn } from "@/lib/utils";

/** The field's accessible name. */
export const SIDEBAR_CHAT_SEARCH_LABEL = "Search chats";

/**
 * The clear glyph, the filled circle with the × cut out of it that iOS and macOS search fields wear (Frank,
 * 2026-11-15: "the x circle is the x fully in a circle, it's a common style - modern"). Lucide has no filled
 * circle-x, so it is one path: the circle, and the cross wound the other way so `evenodd` cuts it out and the
 * field's own tone shows through it in either theme.
 */
function ClearGlyph() {
  return (
    <svg viewBox="0 0 16 16" className="h-4 w-4" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM5.91 11.15 8 9.06l2.09 2.09 1.06-1.06L9.06 8l2.09-2.09-1.06-1.06L8 6.94 5.91 4.85 4.85 5.91 6.94 8l-2.09 2.09Z"
      />
    </svg>
  );
}

export interface SidebarChatSearchFieldProps {
  value: string;
  /** Every key: the field keeps its own text and the caller decides what waits. */
  onChange: (value: string) => void;
  /** The ×, and Escape while there is text. */
  onClear: () => void;
  disabled?: boolean;
  /** ArrowDown in the field: the caller steps into the results. */
  onArrowDown?: () => void;
  inputRef?: RefObject<HTMLInputElement>;
  /** What stands at the box's right end: the filter. */
  end?: ReactNode;
}

/**
 * The chat list's search box: always there, as wide as a row's fill, with the filter's sliders at its right end and, while
 * it holds text, the × that empties it just left of them.
 *
 * The box is a plain fill and not a label round everything in it: a label would hand a press on the filter to the field.
 * Its fill is opaque and nothing in it fades or moves, so its text stays sharp on Windows. Focused it gains a soft
 * hairline and nothing heavier; the caret marks it as well.
 *
 * `relative z-10` paints the box after the results. The browser gives the caret a layer of its own, and text painted after
 * it loses its sharpness on Windows. The sticky headings have the same z-index and come later, so they stay on top.
 */
export function SidebarChatSearchField({ value, onChange, onClear, disabled = false, onArrowDown, inputRef: givenRef, end }: SidebarChatSearchFieldProps) {
  const ownRef = useRef<HTMLInputElement>(null);
  const inputRef = givenRef ?? ownRef;
  const clear = () => {
    onClear();
    // The × leaves with the text, so focus goes back to the field rather than to the page.
    inputRef.current?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" && onArrowDown) {
      event.preventDefault();
      onArrowDown();
      return;
    }
    // With nothing to clear the key passes on, to the drawer for one.
    if (event.key !== "Escape" || !value) return;
    event.preventDefault();
    event.stopPropagation();
    onClear();
  };
  return (
    <div
      data-sidebar-chat-search
      className="relative z-10 flex h-8 items-center rounded-xl bg-sidebar-accent pr-[3px] has-[input:focus]:ring-1 has-[input:focus]:ring-inset has-[input:focus]:ring-[color-mix(in_srgb,hsl(var(--muted-foreground))_45%,hsl(var(--sidebar-accent)))] max-md:h-10 max-md:pr-px"
    >
      <label className={cn("flex h-full min-w-0 flex-1 cursor-text items-center gap-2.5 pl-[9px]", disabled && "cursor-default")}>
        <Search className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          enterKeyHint="search"
          autoComplete="off"
          spellCheck={false}
          aria-label={SIDEBAR_CHAT_SEARCH_LABEL}
          placeholder="Search"
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
          className="h-full min-w-0 flex-1 appearance-none bg-transparent text-sm text-sidebar-foreground outline-none placeholder:text-muted-foreground placeholder:opacity-100 disabled:text-muted-foreground [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-decoration]:hidden"
        />
      </label>
      {value ? (
        <button
          type="button"
          aria-label="Clear search"
          data-sidebar-chat-search-clear
          // Keeps the caret in the field through the press.
          onMouseDown={(event) => event.preventDefault()}
          onClick={clear}
          // 28px round the 16px glyph, on a phone 38 high and wider to the left: beside the filter's own button and never over it. A quiet
          // light grey, the × cut through to the box's own tone.
          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[8px] text-[color-mix(in_srgb,hsl(var(--muted-foreground))_45%,hsl(var(--sidebar-accent)))] transition-colors hover:text-[color-mix(in_srgb,hsl(var(--muted-foreground))_65%,hsl(var(--sidebar-accent)))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring max-md:h-[38px] max-md:w-9 max-md:justify-end max-md:pr-1.5"
        >
          <ClearGlyph />
        </button>
      ) : null}
      {end}
    </div>
  );
}

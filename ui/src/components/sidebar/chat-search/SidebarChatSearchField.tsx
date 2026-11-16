import { Search } from "lucide-react";
import { useRef, type KeyboardEvent, type RefObject } from "react";
import { cn } from "@/lib/utils";

/** The field's accessible name: it has no placeholder (Frank, 2026-11-15: "no watermark"). */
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
  /** Told as the field gains and loses focus: the row closes an empty field that lets go. */
  onFocusChange?: (focused: boolean) => void;
  /** Escape with nothing to clear: the row closes the field. Without it the key passes on. */
  onCollapse?: () => void;
  /** ArrowDown in the field: the row steps into the results. */
  onArrowDown?: () => void;
  /** The input, for the row to give it the caret as it opens the field. */
  inputRef?: RefObject<HTMLInputElement>;
  /** Where the row places the field (its share of the row and its offset from the column). */
  className?: string;
}

/**
 * The sidebar's chat search field, under the agent scope row (Frank, 2026-11-15): an input, not a row. Filled
 * edge to edge it read as a selected chat (Frank, 2026-11-16: "by making it full width it looks like a selected
 * item"), so it is a 30px field with the inputs' hairline (--input) on no fill and the inputs' 8px corners. The
 * agent scope row's search icon opens it over the row (Frank, 2026-11-16), its border 4px outside the sidebar's
 * left column so its 16px glyph stands on the column the headings and the rows' words start on (17px in) and the
 * typed text 10px after it. The glyph and the clear button's glyph sit 4px inside the border.
 * No placeholder, and the clear button only while there is text. `gallery-shell-chat-search-frames.shoot.mjs`
 * measures the columns in a browser. Focused, by pointer or keyboard, the hairline
 * steps to the muted text tone at 45% on the sidebar and nothing else: the 2px ring standing 1px off read as a
 * heavy double outline (Frank, 2026-11-16: "ugly select thing is showing"), and the focus ring's own grey as near
 * black ("the dark border is very dark, softer"). The step is about 1.9:1 on the sidebar, under the 3:1 the global
 * ring keeps; the caret marks the focused field as well.
 */
export function SidebarChatSearchField({ value, onChange, onClear, disabled = false, onFocusChange, onCollapse, onArrowDown, inputRef: givenRef, className }: SidebarChatSearchFieldProps) {
  const ownRef = useRef<HTMLInputElement>(null);
  const inputRef = givenRef ?? ownRef;
  const clear = () => {
    onClear();
    // The × leaves with the text and the field stays open, so focus goes back to it rather than to the page.
    inputRef.current?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" && onArrowDown) {
      event.preventDefault();
      onArrowDown();
      return;
    }
    if (event.key !== "Escape") return;
    if (!value) {
      // Nothing to clear: the row closes the field, or, with no row to close it, the key passes on.
      if (!onCollapse) return;
      event.preventDefault();
      event.stopPropagation();
      onCollapse();
      return;
    }
    // Escape empties the field and keeps the caret.
    event.preventDefault();
    event.stopPropagation();
    onClear();
  };
  return (
      <label
        data-sidebar-chat-search
        className={cn(
          "relative flex h-[30px] cursor-text items-center gap-2.5 rounded-xl border border-input bg-transparent pl-[3px] pr-0 transition-colors",
          "focus-within:border-[color-mix(in_srgb,hsl(var(--muted-foreground))_45%,hsl(var(--sidebar-background)))]",
          disabled && "cursor-default",
          className,
        )}
      >
        <Search className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          enterKeyHint="search"
          autoComplete="off"
          spellCheck={false}
          aria-label={SIDEBAR_CHAT_SEARCH_LABEL}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
          onFocus={() => onFocusChange?.(true)}
          onBlur={() => onFocusChange?.(false)}
          className="h-full min-w-0 flex-1 appearance-none bg-transparent text-sm text-sidebar-foreground outline-none disabled:text-muted-foreground [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-decoration]:hidden"
        />
        {value ? (
          <button
            type="button"
            aria-label="Clear search"
            data-sidebar-chat-search-clear
            // Keeps the caret in the field through the press.
            onMouseDown={(event) => event.preventDefault()}
            onClick={clear}
            // A 24px target round the 16px glyph, grown to 44px under a finger. A quiet light grey, the muted text
            // tone at 35% on the sidebar, with the × cut through to the sidebar's own tone (Frank, 2026-11-16: "and
            // the close button, softer"); hover takes it to 55%, a step towards the text in either theme.
            // Its right edge reaches over the field's 1px border, so its glyph sits 4px inside it, as the search
            // glyph does at the left.
            className="relative -mr-px flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-[color-mix(in_srgb,hsl(var(--muted-foreground))_35%,hsl(var(--sidebar-background)))] transition-colors hover:text-[color-mix(in_srgb,hsl(var(--muted-foreground))_55%,hsl(var(--sidebar-background)))] focus-visible:outline-offset-0"
          >
            <span aria-hidden="true" className="absolute -inset-2.5 hidden [@media(pointer:coarse)]:block" />
            <ClearGlyph />
          </button>
        ) : null}
      </label>
  );
}

import { Search } from "lucide-react";
import { forwardRef, type InputHTMLAttributes, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { SEGMENT_ICON_STROKE } from "./corner-segments";
import { SHELL_PILL_CLASS } from "./ShellSearch";
import { SHELL_SEARCH_TARGET_ATTR, useSearchQuery } from "./useShellSearch";

/**
 * A typing surface in the launcher pill's look (private-repo/1p/plans/ui-shell/, B6, B32):
 * the same h-8 opaque pill, padding, gap and glyph, with an input where the
 * pill has its words. /search's own input and the live-filter pages' input
 * are this one field.
 *
 * The pill is the input's label, so a press anywhere on it (the glyph, the
 * padding) lands in the input; on a touch screen an invisible layer takes the
 * press 6px over and under it too, the ~44px finger target ui-responsive asks
 * of compact controls. Enter blurs, because the results are already live and
 * on a phone that is what puts the keyboard away. Focus lifts the pill to the
 * floating tier, as hover does; the input itself draws no ring.
 */
export interface ShellSearchFieldProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "className"> {
  value: string;
  onChange: (value: string) => void;
  /** The rotating .search-border-glow /search wears. */
  glow?: boolean;
  /** Classes for the pill (width, placement). */
  className?: string;
}

export const ShellSearchField = forwardRef<HTMLInputElement, ShellSearchFieldProps>(
  function ShellSearchField({ value, onChange, glow = false, className, onKeyDown, ...inputProps }, ref) {
    return (
      <ShellSearchFrame glow={glow} className={className}>
        <input
          ref={ref}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            onKeyDown?.(event);
            if (!event.defaultPrevented && event.key === "Enter") event.currentTarget.blur();
          }}
          autoComplete="off"
          {...inputProps}
          className={SHELL_SEARCH_INPUT_CLASS}
        />
      </ShellSearchFrame>
    );
  },
);

/** The input inside the pill: no box and no ring of its own, the pill's text colour and placeholder. */
export const SHELL_SEARCH_INPUT_CLASS =
  "relative z-[1] h-full min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground";

/**
 * The pill around a search input, for an input ShellSearchField cannot be
 * (the Admin search's, which is cmdk's combobox): the label, the touch layer
 * and the glyph, with the input and anything after it as children.
 */
export function ShellSearchFrame({ glow = false, className, children }: { glow?: boolean; className?: string; children: ReactNode }) {
  return (
    <label
      data-shell-search-field
      className={cn(
        SHELL_PILL_CLASS,
        "relative cursor-text text-xs focus-within:shadow-floating",
        glow && "search-border-glow",
        className,
      )}
    >
      <span aria-hidden="true" className="absolute inset-x-0 -inset-y-1.5 hidden [@media(pointer:coarse)]:block" />
      <Search className="relative z-[1] h-4 w-4 shrink-0" strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
      {children}
    </label>
  );
}

/**
 * /search's own input (B6): in the page, at every width, bound to `?q=` by
 * useSearchQuery (typing writes it with replace once it pauses), with the scope's
 * placeholder, the glow, the caret on arrival and the phone keyboard's Search
 * key. Ctrl K focuses and selects it (useShellSearch).
 */
export function SearchQueryInput({ className }: { className?: string }) {
  const { value, onChange, commit, placeholder } = useSearchQuery();
  return (
    <ShellSearchField
      type="search"
      enterKeyHint="search"
      value={value}
      onChange={onChange}
      // Enter searches now rather than after the pause (the field then blurs).
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
      }}
      placeholder={placeholder}
      aria-label={placeholder}
      aria-keyshortcuts="Control+K Meta+K"
      // Arriving at /search puts the caret here; a scope tab's replace
      // navigation keeps the page mounted, so it does not steal focus again.
      autoFocus
      {...{ [SHELL_SEARCH_TARGET_ATTR]: "" }}
      className={cn("w-full", className)}
    />
  );
}

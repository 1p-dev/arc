import { MoreVertical } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ROUTING_COPY } from "./copy";
import type { RoutingPlace } from "./types";

/**
 * The small menu a row's grip opens (a click or a tap on the grip that is not
 * a drag, or Enter or Space on it): the reorder and the move across the line
 * for anyone who cannot or would rather not drag (a screen reader, a keyboard,
 * a switch, WCAG 2.2 SC 2.5.7). It has no button of its own: the grip is the
 * control, so this draws only an invisible anchor over the grip for the menu to
 * hang from, and puts focus back on the grip when it closes. Words, never
 * arrows: "earlier" and "later" in the order. A row below the line has no
 * earlier or later, since nothing keeps an order there: it only crosses the
 * line (found dead on mai, 2026-11-15).
 */
export function RowMenu({
  rowId,
  gripId,
  place,
  first,
  last,
  line,
  open,
  onOpenChange,
  onEarlier,
  onLater,
  onAcross,
  items,
}: {
  rowId: string;
  /** The grip's id: it names the menu, so the menu is read as the grip's own. */
  gripId: string;
  place: RoutingPlace;
  first: boolean;
  last: boolean;
  line: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onEarlier: () => void;
  onLater: () => void;
  onAcross: () => void;
  /** The page's own items, after the moves. */
  items?: ReadonlyArray<{ label: string; onSelect: () => void }>;
}) {
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        {/* Never reached by a pointer or the keyboard: the grip carries both. It only gives the menu a place to hang. */}
        <span aria-hidden="true" tabIndex={-1} className="pointer-events-none absolute inset-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        aria-labelledby={gripId}
        onCloseAutoFocus={(event) => {
          // The row may have moved across the line and remounted, so the grip is found by its row, not by a ref.
          event.preventDefault();
          document.querySelector<HTMLElement>(`[data-routing-grip="${CSS.escape(rowId)}"]`)?.focus();
        }}
      >
        {line && place === "notRoutable" ? null : (
          <>
            <DropdownMenuItem disabled={first} onSelect={onEarlier}>
              Move earlier in the order
            </DropdownMenuItem>
            <DropdownMenuItem disabled={last} onSelect={onLater}>
              Move later in the order
            </DropdownMenuItem>
          </>
        )}
        {line ? (
          <DropdownMenuItem onSelect={onAcross}>
            {place === "routable" ? ROUTING_COPY.stopAutomatically : ROUTING_COPY.useAutomatically}
          </DropdownMenuItem>
        ) : null}
        {items && items.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            {items.map((item) => (
              <DropdownMenuItem key={item.label} onSelect={item.onSelect}>
                {item.label}
              </DropdownMenuItem>
            ))}
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The row's options menu when the row has no drag grip (a lone row in a `plainWhenAlone` list, or a locked row)
 * and the page gave it actions of its own (such as "Remove from <pool>", D-1207 point 2).
 */
export function BareRowMenu({
  rowId,
  rowName,
  disabled,
  open,
  onOpenChange,
  buttonClassName,
  items,
}: {
  rowId: string;
  rowName: string;
  disabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  buttonClassName: string;
  items: ReadonlyArray<{ label: string; onSelect: () => void }>;
}) {
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          data-routing-row-menu={rowId}
          aria-label={`Options for ${rowName}`}
          title="Options"
          className={buttonClassName}
        >
          <MoreVertical className="size-4" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {items.map((item) => (
          <DropdownMenuItem key={item.label} onSelect={item.onSelect}>
            {item.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

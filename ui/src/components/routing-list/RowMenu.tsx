import { MoreHorizontal } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ROUTING_COPY } from "./copy";
import type { RoutingPlace } from "./types";

/**
 * The quiet menu on a row: the reorder and the move across the line for anyone
 * who cannot or would rather not drag (a screen reader, a keyboard, a
 * switch). Words, never arrows: "earlier" and "later" in the order.
 */
export function RowMenu({
  name,
  place,
  first,
  last,
  line,
  disabled,
  onEarlier,
  onLater,
  onAcross,
}: {
  name: string;
  place: RoutingPlace;
  first: boolean;
  last: boolean;
  line: boolean;
  disabled: boolean;
  onEarlier: () => void;
  onLater: () => void;
  onAcross: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={`More for ${name}`}
          className="flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 aria-expanded:bg-accent [@media(pointer:coarse)]:size-11"
        >
          <MoreHorizontal className="size-4" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem disabled={first} onSelect={onEarlier}>
          Move earlier in the order
        </DropdownMenuItem>
        <DropdownMenuItem disabled={last} onSelect={onLater}>
          Move later in the order
        </DropdownMenuItem>
        {line ? (
          <DropdownMenuItem onSelect={onAcross}>
            {place === "routable" ? ROUTING_COPY.stopAutomatically : ROUTING_COPY.useAutomatically}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

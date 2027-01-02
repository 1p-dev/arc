import { ExternalLink, MoreHorizontal } from "lucide-react";
import { PANEL_BAND_BUTTON, PanelBandControls, usePanelControlsSlot } from "@/components/panels/panel-controls-slot";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { CHAT_ITEM_PLACE_LABEL, chatItemKey, type ChatItemPlace } from "./chat-item";
import { useItemPlace, useMoveItem, useOfferedPlaces, type MovableItem } from "./chat-items-context";
import { useFocusAfterMove } from "./focus-after-move";

/** The app menu's shape and words (`AppPlaceMenu`), over the places an item can be shown. */
function PlaceChoices({ here, offered, title, onMove }: { here: ChatItemPlace; offered: readonly ChatItemPlace[]; title: string; onMove: (to: ChatItemPlace) => void }) {
  return (
    <DropdownMenuContent align="end" className="w-56">
      <DropdownMenuLabel inset className="truncate text-xs font-normal text-muted-foreground">
        Show {title}
      </DropdownMenuLabel>
      <DropdownMenuRadioGroup value={here} onValueChange={(to) => onMove(to as ChatItemPlace)}>
        {offered.map((place) => (
          <DropdownMenuRadioItem key={place} value={place} data-item-place={place}>
            {CHAT_ITEM_PLACE_LABEL[place]}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  );
}

function useChoices(movable: MovableItem) {
  const offered = useOfferedPlaces(movable);
  const here = useItemPlace(movable.item);
  const move = useMoveItem(movable);
  return { offered, here, onMove: (to: ChatItemPlace) => void move(to), label: `Show ${movable.title} somewhere else` };
}

/**
 * The icon at the end of an item's title line in the chat, and its menu. Nothing where there is no other place to show
 * the item. `className` is for where the icon stands; its margin keeps the title's line at its own height. `disabled`
 * while the item must stay where it is.
 */
export function ItemPlaceIcon({ movable, disabled, className }: { movable: MovableItem; disabled?: boolean; className?: string }) {
  const { label, ...choices } = useChoices(movable);
  const trigger = useFocusAfterMove(chatItemKey(movable.item));
  if (choices.offered.length < 2) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          ref={trigger}
          type="button"
          disabled={disabled}
          aria-label={label}
          title="Show somewhere else"
          data-item-place-icon={chatItemKey(movable.item)}
          className={cn(
            "group/place relative -my-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full [corner-shape:round] transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50 data-[state=open]:bg-accent",
            // A finger's 44px in height on a touch screen, with no change to the line's. To the right it reaches 4px, for a
            // phone's edge. To the left 4px too, for what stands beside it on a title's line, and a full 44px where it is
            // over a card's corner (--uc-place-reach, ui-cards/styles/chat.css).
            "[@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-y-2 [@media(pointer:coarse)]:after:-right-1 [@media(pointer:coarse)]:after:left-[calc(-1*var(--uc-place-reach,4px))] [@media(pointer:coarse)]:after:content-['']",
            className,
          )}
        >
          {/* The tone is on the icon: a card's own buttons take the text's colour (ui-cards/styles/tokens.css). */}
          <ExternalLink
            aria-hidden="true"
            className="h-4 w-4 text-muted-foreground group-hover/place:text-foreground group-data-[state=open]/place:text-foreground"
          />
        </button>
      </DropdownMenuTrigger>
      <PlaceChoices {...choices} title={movable.title} />
    </DropdownMenu>
  );
}

/** The same menu on the tabs' band, while the item's tab is the one on screen. */
export function ItemTabMenu({ movable, disabled }: { movable: MovableItem; disabled?: boolean }) {
  const slot = usePanelControlsSlot();
  const { label, ...choices } = useChoices(movable);
  if (choices.offered.length < 2) return null;
  return (
    <PanelBandControls slot={slot ?? null}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" disabled={disabled} className={PANEL_BAND_BUTTON} aria-label={label} title="Show somewhere else" data-item-tab-menu={chatItemKey(movable.item)}>
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <PlaceChoices {...choices} title={movable.title} />
      </DropdownMenu>
    </PanelBandControls>
  );
}

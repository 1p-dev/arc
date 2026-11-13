/**
 * The segmented control's look on a `ToggleGroup` (ui-components: a short
 * multi-state choice): one muted track the height of a regular button, the
 * chosen word on a soft raised chip. The track goes on `ToggleGroup`, the item
 * on each `ToggleGroupItem`.
 */
export const SEGMENTED_TRACK_CLASS = "h-[34px] gap-0 rounded-[10px] bg-muted p-[3px]";
export const SEGMENTED_ITEM_CLASS =
  "h-7 rounded-[7px] px-3 text-[13px] font-medium text-muted-foreground hover:bg-transparent hover:text-foreground data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-surface";

/**
 * An item's floor for a choice of short figures beside words (20%, 50% beside "When full"; 5%, 10% beside
 * "Tokens"): the figures share one width, so the choice reads as a set and not as chips cut to their labels.
 */
export const SEGMENTED_ITEM_FIGURE_CLASS = "min-w-[3.25rem]";

/**
 * A segmented control on a card (the chat settings' rows). In dark the track's Hover tone is the card's own
 * (#323130 on #30302F), so the track vanished and the chosen chip, in the surface tone, sat in a dip. On a card the
 * track recedes to the page's tone and the chip takes the cards' segmented thumb (`--uc-thumb` in
 * ui-cards/styles/tokens.css, the reference control: the Hover tone lifted towards white). Light needs nothing.
 */
export const SEGMENTED_TRACK_ON_CARD_CLASS = "dark:bg-background";
export const SEGMENTED_ITEM_ON_CARD_CLASS = "dark:data-[state=on]:bg-[color-mix(in_srgb,hsl(var(--muted))_82%,white)]";

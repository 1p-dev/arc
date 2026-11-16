/**
 * The segmented control's look on a `ToggleGroup` (ui-components: a short
 * multi-state choice): one muted track the height of a regular button, the
 * chosen word on a soft raised chip. The track goes on `ToggleGroup`, the item
 * on each `ToggleGroupItem`.
 *
 * In dark the track is not `--muted`: that is the Hover tone (#323130), one step from the card and dialog surface
 * (#30302F), so on either the track vanished. It is sunk below the page tone (the page's own, 55% towards black) and
 * edged with the input hairline, so it reads as a well on the page, a card or a dialog alike. The chosen chip stays
 * the surface tone, which stands clear of the sunk track. Light keeps the Hover-tone track.
 */
export const SEGMENTED_TRACK_CLASS =
  "h-[34px] gap-0 rounded-[10px] bg-muted p-[3px] dark:bg-[color-mix(in_srgb,hsl(var(--background))_55%,black)] dark:shadow-[inset_0_0_0_1px_hsl(var(--input))]";
export const SEGMENTED_ITEM_CLASS =
  "h-7 rounded-[7px] px-3 text-[13px] font-medium text-muted-foreground hover:bg-transparent hover:text-foreground data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-surface";

/**
 * An item's floor for a choice of short figures beside words (20%, 50% beside "When full"; 5%, 10% beside
 * "Tokens"): the figures share one width, so the choice reads as a set and not as chips cut to their labels.
 */
export const SEGMENTED_ITEM_FIGURE_CLASS = "min-w-[3.25rem]";

/**
 * A segmented control on a card (the chat settings' rows). The track already reads on a card, so only the chosen chip
 * lifts: it takes the cards' segmented thumb (`--uc-thumb` in ui-cards/styles/tokens.css, the reference control: the
 * Hover tone lifted towards white). Light needs nothing.
 */
export const SEGMENTED_ITEM_ON_CARD_CLASS = "dark:data-[state=on]:bg-[color-mix(in_srgb,hsl(var(--muted))_82%,white)]";

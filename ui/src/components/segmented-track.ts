/**
 * The segmented control's look on a `ToggleGroup` (ui-components: a short
 * multi-state choice): one muted track the height of a regular button, the
 * chosen word on a soft raised chip. The track goes on `ToggleGroup`, the item
 * on each `ToggleGroupItem`.
 *
 * In dark the chip is the cards' segmented thumb (`--uc-thumb` in
 * ui-cards/styles/tokens.css, the reference control): the Hover tone lifted
 * towards white. The surface tone it took in light is one step darker than the
 * dark track, so the chosen word sat in a dip, and on a card, which shares the
 * track's tone, it all but vanished (the chat settings' rows, 2026-11-13).
 */
export const SEGMENTED_TRACK_CLASS = "h-[34px] gap-0 rounded-[10px] bg-muted p-[3px]";
export const SEGMENTED_ITEM_CLASS =
  "h-7 rounded-[7px] px-3 text-[13px] font-medium text-muted-foreground hover:bg-transparent hover:text-foreground data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-surface dark:data-[state=on]:bg-[color-mix(in_srgb,hsl(var(--muted))_82%,white)]";

/**
 * An item's floor for a choice of short figures beside words (20%, 50% beside "When full"; 5%, 10% beside
 * "Tokens"): the figures share one width, so the choice reads as a set and not as chips cut to their labels.
 */
export const SEGMENTED_ITEM_FIGURE_CLASS = "min-w-[3.25rem]";

export type HorizontalScrollState = {
  canScrollLeft: boolean;
  canScrollRight: boolean;
};

export function getHorizontalScrollState({
  scrollLeft,
  clientWidth,
  scrollWidth,
}: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}): HorizontalScrollState {
  const maximum = Math.max(0, scrollWidth - clientWidth);
  return {
    canScrollLeft: scrollLeft > 1,
    canScrollRight: scrollLeft < maximum - 1,
  };
}

export type HorizontalItemBounds = {
  value: string;
  left: number;
  right: number;
};

/** Return tabs that are even partly outside the visible strip. */
export function getHiddenHorizontalItemValues({
  viewportLeft,
  viewportRight,
  items,
}: {
  viewportLeft: number;
  viewportRight: number;
  items: HorizontalItemBounds[];
}): string[] {
  return items
    .filter((item) => item.value && (item.left < viewportLeft - 1 || item.right > viewportRight + 1))
    .map((item) => item.value);
}

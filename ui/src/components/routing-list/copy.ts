/**
 * The words of the routing lists, in one place so every page says the same
 * thing (section 05, "The words"). "Routable" stays the name in the code and
 * the tools; the pages say "used automatically" and "only when you pick it".
 */
export const ROUTING_COPY = {
  automaticHeading: "Used automatically",
  automaticHint: "Tried in this order. The first that can serve answers.",
  automaticEmpty: "Nothing is used automatically here. Player One will not pick anything by itself.",
  pickedHeading: "Only when you pick it",
  pickedHint: "Never used by itself. Still works when you choose it.",
  pickedEmpty: "Nothing here. Drag a row down to stop using it automatically.",
  dropHere: "Drop here to stop using it automatically",
  dropHereAutomatic: "Drop here to use it automatically",
  useAutomatically: "Use automatically",
  stopAutomatically: "Only when I pick it",
  /** A kind page's row options (`KindRowOptions`): the move across the line as an action, and the way to the row's account. */
  stopUsingAutomatically: "Stop using automatically",
  openAccount: "Open account",
} as const;

/** The announcement a screen reader hears after a move. */
export function moveAnnouncement(name: string, place: "routable" | "notRoutable", position: number, count: number): string {
  return place === "routable"
    ? `${name}: used automatically, position ${position} of ${count}`
    : `${name}: only when you pick it, position ${position} of ${count}`;
}
